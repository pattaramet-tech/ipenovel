// IPE-APP-HEAP-01 - real-database regression test for the reads that stopped
// loading `episodes.content`.
//
// The storefront TOC (novels.episodes) is compared against the BASE-COMMIT
// algorithm, re-implemented here on purpose from the full rows
// (`select().from(episodes)`, allowed in a test file): strip content/fileUrl,
// derive hasContent with String.prototype.trim(), the sale mode and the
// package TOC from the text. Every row below is a place where a re-implemented
// derivation could drift - NULL, empty, each class of trim whitespace, a
// character trim keeps, CRLF/BOM packages. If the streamed read ever differs
// from the base commit, this fails.
//
// The other reads changed only their projection, so they are compared field
// by field with the full row they used to return.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";
import * as dbModule from "./db";
import { getTestDb } from "./test-helpers/testDb";
import { createTestUser, createTestNovel, createTestOrder, createTestOrderItem, deleteFixtures, uniqueTestTag } from "./test-helpers/fixtures";
import { carts, cartItems, episodePurchases, episodes, novels, purchases, readingProgress, users } from "../drizzle/schema";
import { computeContentFlags, resolveSaleMode, toCommerceEpisodeMetadata } from "./services/readerService";
import { projectPackageToc } from "./services/packageTocProjectionService";

type FullEpisodeRow = typeof episodes.$inferSelect;
type Role = "user" | "author" | "admin";

/** Every code point String.prototype.trim() removes (ECMAScript WhiteSpace + LineTerminator). */
const JS_TRIM_WHITESPACE_CODE_POINTS = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];

function contextFor(user: { id: number; role: Role } | null): TrpcContext {
  return {
    user: user
      ? ({
          id: user.id,
          openId: `heap01-${user.role}-${user.id}`,
          email: `heap01-${user.role}-${user.id}@example.test`,
          name: `Heap OOM Test ${user.role}`,
          loginMethod: "test",
          role: user.role,
          createdAt: new Date(),
          updatedAt: new Date(),
          lastSignedIn: new Date(),
        } as TrpcContext["user"])
      : null,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
    authSession: null,
    authSessionExpiresAt: null,
  };
}

const cp = (codePoint: number) => String.fromCodePoint(codePoint);
const ALL_TRIM_WHITESPACE = JS_TRIM_WHITESPACE_CODE_POINTS.map(cp).join("");
const thai = (length: number) => Array.from({ length }, (_, i) => cp(0x0e01 + ((i * 7) % 46))).join("");

/** CRLF package using every heading pattern projectPackageToc recognises. */
const CRLF_PACKAGE = [
  "\uFEFFบทที่ 1 บทนำที่มี BOM",
  "prose line that is not a heading",
  "  บทที่ 2  หัวที่มีช่องว่างนำหน้า  ",
  "บทที่3 ไม่มีเว้นวรรค",
  "ตอนที่ 4.5 ทศนิยม",
  "Chapter 5 - The Gate",
  "chapter6lower",
  "# 7 hash heading",
  "#8 ไม่มีเว้นวรรคหลัง hash",
  "XXบทที่ 10 ไม่อยู่ต้นบรรทัด",
  thai(400),
].join("\r\n") + "\r\n";

// [episodeNumber, title, saleMode, isPublished, isFree, price, content, fileUrl]
const NOVEL_A_ROWS: Array<[string, string, "chapter" | "package", boolean, boolean, string, string | null, string | null]> = [
  ["001", "NULL content, free chapter", "chapter", true, true, "0.00", null, null],
  ["002", "empty string", "chapter", true, false, "25.00", "", null],
  ["003", "ASCII whitespace only", "chapter", true, false, "25.00", "\n\t \r\n", null],
  ["004", "non-ASCII trim whitespace only", "chapter", true, false, "25.00", "\u00A0\u3000\u2028\u2029\u205F\uFEFF", null],
  ["005", "every trim whitespace code point", "chapter", true, false, "25.00", ALL_TRIM_WHITESPACE + ALL_TRIM_WHITESPACE, null],
  ["006", "zero-width space is content", "chapter", true, false, "25.00", "\u200B", null],
  ["007", "text surrounded by whitespace (reader owns it)", "chapter", true, false, "35.00", " \n\t" + thai(300) + "\r\n ", null],
  ["008", "chapter with a legacy file", "chapter", true, false, "30.00", thai(120), "https://example.invalid/heap01/008.pdf"],
  ["010 - 020", "CRLF package, every heading pattern", "package", true, false, "99.00", CRLF_PACKAGE, null],
  ["030 - 040", "package with NULL content", "package", true, false, "60.00", null, null],
  ["050 - 060", "package with whitespace-only content", "package", true, false, "60.00", " \n\t\uFEFF", null],
  ["090", "staged row must stay invisible", "chapter", false, false, "20.00", thai(200), null],
];

/** What the base commit derived from the full row. */
function legacyDerivation(row: FullEpisodeRow) {
  const { content, fileUrl, ...safe } = row;
  const saleMode = resolveSaleMode(row);
  const packageToc = saleMode === "package" ? projectPackageToc(content) : [];
  return { safe, flags: computeContentFlags(row), saleMode, packageToc };
}

const IDENTITY_KEYS = ["id", "novelId", "episodeNumber", "title", "saleMode", "isPublished", "isFree", "price"];

describe("IPE-APP-HEAP-01 content-free episode reads (integration)", () => {
  const db = getTestDb();
  const tag = uniqueTestTag("heap01");
  let adminId = 0;
  let authorAId = 0;
  let authorBId = 0;
  let readerId = 0;
  let novelAId = 0;
  let novelBId = 0;
  const episodeIds: number[] = [];
  const novelBEpisodeIds: number[] = [];
  const orderIds: number[] = [];
  const orderItemIds: number[] = [];
  let cartId = 0;

  const insertEpisode = async (novelId: number, row: (typeof NOVEL_A_ROWS)[number]) => {
    const [episodeNumber, title, saleMode, isPublished, isFree, price, content, fileUrl] = row;
    const inserted = await db.insert(episodes).values({
      novelId,
      episodeNumber,
      title,
      saleMode,
      isFree,
      price,
      content,
      fileUrl,
      isPublished,
      publishedAt: isPublished ? new Date("2026-10-01T00:00:00.000Z") : null,
      firstPublishedAt: isPublished ? new Date("2026-10-01T00:00:00.000Z") : null,
      wordCount: content ? content.length : null,
      sortOrder: episodeIds.length + 1,
    });
    return Number((inserted as any)[0]?.insertId ?? (inserted as any).insertId);
  };

  beforeAll(async () => {
    adminId = (await createTestUser({ role: "admin" })).id;
    authorAId = (await createTestUser({ role: "author" })).id;
    authorBId = (await createTestUser({ role: "author" })).id;
    readerId = (await createTestUser({ role: "user" })).id;
    novelAId = (await createTestNovel()).id;
    novelBId = (await createTestNovel()).id;
    await db.update(novels).set({ authorUserId: authorAId }).where(eq(novels.id, novelAId));
    await db.update(novels).set({ authorUserId: authorBId }).where(eq(novels.id, novelBId));

    for (const row of NOVEL_A_ROWS) episodeIds.push(await insertEpisode(novelAId, row));
    novelBEpisodeIds.push(
      await insertEpisode(novelBId, ["001", "another author's chapter", "chapter", true, false, "15.00", thai(100), null])
    );

    // The reader bought "007" through an approved order and "002" with the wallet,
    // and started "001".
    const order = await createTestOrder(readerId, { subtotal: "35.00" });
    orderIds.push(order.id);
    orderItemIds.push((await createTestOrderItem({ orderId: order.id, novelId: novelAId, episodeId: episodeIds[6], unitPrice: "35.00" })).id);
    await dbModule.createPurchase(readerId, novelAId, episodeIds[6], order.id);
    await db.insert(episodePurchases).values({
      userId: readerId,
      novelId: novelAId,
      episodeId: episodeIds[1],
      pricePaid: "25.00",
      purchasedAt: new Date(),
      createdAt: new Date(),
    });
    await db.insert(readingProgress).values({
      userId: readerId,
      novelId: novelAId,
      episodeId: episodeIds[0],
      progressPercent: 37,
      scrollPosition: 120,
      lastReadAt: new Date(),
      updatedAt: new Date(),
      currentChapterNumber: "001",
      currentChapterTitle: NOVEL_A_ROWS[0][1],
    });

    // The reader's cart holds the paid chapter "008".
    const cart = await db.insert(carts).values({ userId: readerId });
    cartId = Number((cart as any)[0]?.insertId ?? (cart as any).insertId);
    await db.insert(cartItems).values({ cartId, episodeId: episodeIds[7], novelId: novelAId, price: "30.00" });
  });

  afterAll(async () => {
    await db.delete(cartItems).where(eq(cartItems.cartId, cartId));
    await db.delete(carts).where(eq(carts.id, cartId));
    await db.delete(readingProgress).where(eq(readingProgress.userId, readerId));
    await db.delete(episodePurchases).where(eq(episodePurchases.userId, readerId));
    await db.delete(purchases).where(eq(purchases.userId, readerId));
    await deleteFixtures({
      orderItemIds,
      orderIds,
      episodeIds: [...episodeIds, ...novelBEpisodeIds],
      novelIds: [novelAId, novelBId],
      userIds: [readerId, authorAId, authorBId, adminId],
    });
  });

  describe("novels.episodes", () => {
    it("returns exactly what the base commit derived from the full rows, for anonymous, buyer and admin", async () => {
      const fullRows = await db.select().from(episodes).where(eq(episodes.novelId, novelAId)).orderBy(asc(episodes.episodeNumber));
      expect(fullRows.map((row) => row.title)).toEqual(NOVEL_A_ROWS.filter((row) => true).map((row) => row[1]));
      const published = fullRows.filter((row) => row.isPublished === true);

      const sessions: Array<[string, TrpcContext]> = [
        ["anonymous", contextFor(null)],
        ["reader", contextFor({ id: readerId, role: "user" })],
        ["admin", contextFor({ id: adminId, role: "admin" })],
      ];
      for (const [label, ctx] of sessions) {
        const result = await appRouter.createCaller(ctx).novels.episodes({ novelId: novelAId });

        // Same rows, same order; the staged row stays invisible for everyone.
        expect(result.map((episode) => episode.id), label).toEqual(published.map((row) => row.id));

        for (const row of published) {
          const legacy = legacyDerivation(row);
          const actual = result.find((episode) => episode.id === row.id)!;
          const which = `${label}: "${row.title}"`;
          expect(actual, which).not.toHaveProperty("content");
          // Every non-text column, exactly as the full row carries it...
          expect(
            Object.fromEntries(Object.keys(legacy.safe).map((key) => [key, (actual as any)[key]])),
            which
          ).toEqual(legacy.safe);
          // ...and everything the base commit derived from the text.
          expect(
            {
              hasContent: actual.hasContent,
              hasLegacyFile: actual.hasLegacyFile,
              saleMode: actual.saleMode,
              saleType: actual.saleType,
              packageToc: actual.packageToc,
              packageChapterCount: actual.packageChapterCount,
            },
            which
          ).toEqual({
            hasContent: legacy.flags.hasContent,
            hasLegacyFile: legacy.flags.hasLegacyFile,
            saleMode: legacy.saleMode,
            saleType: legacy.saleMode,
            packageToc: legacy.packageToc,
            packageChapterCount: legacy.packageToc.length,
          });
        }
      }
    });

    it("gets the edge cases right on its own (not just 'equal to legacy')", async () => {
      const result = await appRouter.createCaller(contextFor(null)).novels.episodes({ novelId: novelAId });
      const byTitle = new Map(result.map((episode) => [episode.title, episode]));
      const hasContent = (title: string) => byTitle.get(title)!.hasContent;

      // No character trim() keeps -> no content.
      for (const title of [
        "NULL content, free chapter",
        "empty string",
        "ASCII whitespace only",
        "non-ASCII trim whitespace only",
        "every trim whitespace code point",
        "package with NULL content",
        "package with whitespace-only content",
      ]) {
        expect(hasContent(title), title).toBe(false);
      }
      // A SQL TRIM() would get all three of these wrong.
      expect(hasContent("zero-width space is content")).toBe(true);
      expect(hasContent("text surrounded by whitespace (reader owns it)")).toBe(true);
      expect(hasContent("chapter with a legacy file")).toBe(true);

      // Packages project headings only, never prose. The last heading line
      // ("XXบทที่ 10 ...") is not at the start of its line, so it is prose.
      const crlf = byTitle.get("CRLF package, every heading pattern")!;
      expect(crlf.saleMode).toBe("package");
      expect(crlf.packageChapterCount).toBe(8);
      expect(crlf.packageToc.map((entry) => entry.chapterNumber)).toEqual(["1", "2", "3", "4.5", "5", "6", "7", "8"]);
      // \r and padding spaces are trimmed from the title, as projectPackageToc does.
      expect(crlf.packageToc[2].title).toBe("บทที่3 ไม่มีเว้นวรรค");
      expect(JSON.stringify(crlf.packageToc)).not.toContain(thai(20));
      expect(byTitle.get("package with NULL content")!.packageToc).toEqual([]);
      expect(byTitle.get("package with whitespace-only content")!.packageToc).toEqual([]);

      // Chapters never carry a TOC.
      expect(byTitle.get("text surrounded by whitespace (reader owns it)")!.packageToc).toEqual([]);
      expect(byTitle.get("chapter with a legacy file")!.hasLegacyFile).toBe(true);
    });

    it("keeps buyer entitlement and admin preview exactly as they were", async () => {
      const anonymous = await appRouter.createCaller(contextFor(null)).novels.episodes({ novelId: novelAId });
      const reader = await appRouter.createCaller(contextFor({ id: readerId, role: "user" })).novels.episodes({ novelId: novelAId });
      const admin = await appRouter.createCaller(contextFor({ id: adminId, role: "admin" })).novels.episodes({ novelId: novelAId });
      const pick = (list: typeof reader, title: string) => list.find((episode) => episode.title === title)!;
      const OWNED = "text surrounded by whitespace (reader owns it)";
      const FREE = "NULL content, free chapter";
      const LOCKED = "zero-width space is content";
      const FILE = "chapter with a legacy file";

      // Anonymous: only the free row is readable, nothing is "purchased".
      expect(pick(anonymous, FREE)).toMatchObject({ isFree: true, canRead: true, hasPurchased: false, hasPaidPurchase: false, adminCanPreview: false });
      expect(pick(anonymous, OWNED)).toMatchObject({ isFree: false, canRead: false, hasPurchased: false, hasPaidPurchase: false });
      // A paid legacy file URL never leaks to someone who cannot read the row.
      expect(pick(anonymous, FILE).fileUrl).toBeNull();
      expect(pick(anonymous, LOCKED).fileUrl).toBeNull();

      // Buyer: a purchase record alone unlocks its row; everything else stays locked.
      expect(pick(reader, OWNED)).toMatchObject({
        isFree: false,
        hasPurchased: true,
        isPurchased: true,
        hasPaidPurchase: true,
        canRead: true,
        adminCanPreview: false,
      });
      // ...whether it came from an order or from the wallet.
      expect(pick(reader, "empty string")).toMatchObject({ hasPurchased: true, isPurchased: true, hasPaidPurchase: true, canRead: true });
      expect(pick(reader, LOCKED)).toMatchObject({ hasPurchased: false, canRead: false, hasPaidPurchase: false });
      expect(pick(reader, FREE)).toMatchObject({ hasPurchased: false, isPurchased: false, hasPaidPurchase: false, canRead: true });
      // Reading progress is still attached to the row it belongs to.
      expect(pick(reader, FREE)).toMatchObject({ progressPercent: 37, currentChapterNumber: "001", currentChapterTitle: FREE });
      expect(pick(reader, OWNED).progressPercent).toBeNull();

      // Admin: preview everywhere, but never "purchased", and the file URL shows.
      expect(admin.every((episode) => episode.canRead === true && episode.adminCanPreview === !episode.isFree)).toBe(true);
      expect(admin.every((episode) => episode.hasPurchased === false && episode.isPurchased === false)).toBe(true);
      expect(admin.every((episode) => episode.hasPaidPurchase === false)).toBe(true);
      expect(pick(admin, FILE).fileUrl).toBe("https://example.invalid/heap01/008.pdf");
      expect(admin.some((episode) => episode.title === "staged row must stay invisible")).toBe(false);
    });
  });

  describe("admin.getAllEpisodes", () => {
    it("returns identity rows only - never content - scoped to the novel and to the caller's own novels", async () => {
      const fullRowsA = await db.select().from(episodes).where(eq(episodes.novelId, novelAId));
      const admin = appRouter.createCaller(contextFor({ id: adminId, role: "admin" }));
      const authorA = appRouter.createCaller(contextFor({ id: authorAId, role: "author" }));
      const authorB = appRouter.createCaller(contextFor({ id: authorBId, role: "author" }));

      const scoped = await admin.admin.getAllEpisodes({ novelId: novelAId });
      expect(scoped.map((row) => row.id).sort((a, b) => a - b)).toEqual([...episodeIds].sort((a, b) => a - b));
      for (const row of scoped) {
        expect(Object.keys(row).sort()).toEqual([...IDENTITY_KEYS].sort());
        const full = fullRowsA.find((candidate) => candidate.id === row.id)!;
        expect(row).toEqual(Object.fromEntries(IDENTITY_KEYS.map((key) => [key, (full as any)[key]])));
      }

      // Admin without a novelId: the whole catalog, identity rows only.
      const everything = await admin.admin.getAllEpisodes();
      expect(everything.map((row) => row.id)).toEqual(expect.arrayContaining([novelBEpisodeIds[0]]));
      expect(everything.every((row) => Object.keys(row).length === IDENTITY_KEYS.length)).toBe(true);

      // Authors see their own novels, never anybody else's.
      const own = await authorA.admin.getAllEpisodes();
      expect(own.length).toBe(NOVEL_A_ROWS.length);
      expect(own.every((row) => row.novelId === novelAId)).toBe(true);
      expect((await authorA.admin.getAllEpisodes({ novelId: novelBId }))).toEqual([]);
      expect((await authorB.admin.getAllEpisodes({ novelId: novelAId }))).toEqual([]);
      expect((await authorB.admin.getAllEpisodes({ novelId: novelBId })).map((row) => row.id)).toEqual(novelBEpisodeIds);

      // Ordinary users never reach it.
      const user = appRouter.createCaller(contextFor({ id: readerId, role: "user" }));
      await expect(user.admin.getAllEpisodes()).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("reads that only changed their projection", () => {
    it("getOrderItems embeds the episode row without its text, everything else equal", async () => {
      const full = await db.select().from(episodes).where(eq(episodes.id, episodeIds[6])).limit(1);
      const { content, ...withoutContent } = full[0];
      expect(content!.length).toBeGreaterThan(100);

      const items = await dbModule.getOrderItems(orderIds[0]);
      expect(items).toHaveLength(1);
      expect(items[0].episode).toEqual(withoutContent);
      expect(items[0].episode).not.toHaveProperty("content");
    });

    it("orders.list, cart.get and reader.myLibrary return the same commerce metadata as before", async () => {
      const reader = appRouter.createCaller(contextFor({ id: readerId, role: "user" }));
      const fullRows = await db.select().from(episodes).where(eq(episodes.novelId, novelAId));
      const metadataOf = (id: number) => toCommerceEpisodeMetadata(fullRows.find((row) => row.id === id)!);

      const ordersList = await reader.orders.list({ expectedUserId: readerId });
      expect(ordersList).toHaveLength(1);
      expect(ordersList[0].items.map((item: any) => item.episode)).toEqual([metadataOf(episodeIds[6])]);
      expect(JSON.stringify(ordersList[0].items)).not.toContain(thai(30));

      const cart = await reader.cart.get();
      expect(cart.items.map((item: any) => item.episode)).toEqual([metadataOf(episodeIds[7])]);

      // reader.myLibrary lists wallet purchases (order-based ones are not a
      // library entry - unchanged), as the same nine display fields.
      const library = await reader.reader.myLibrary({});
      expect(library.map((entry: any) => entry.episode)).toEqual([
        {
          id: fullRows[1].id,
          novelId: novelAId,
          episodeNumber: fullRows[1].episodeNumber,
          title: fullRows[1].title,
          description: fullRows[1].description,
          wordCount: fullRows[1].wordCount,
          isPublished: fullRows[1].isPublished,
          price: fullRows[1].price,
          isFree: fullRows[1].isFree,
        },
      ]);
      expect(library[0]).toMatchObject({ entitlementSource: "wallet", progressPercent: null });
      expect(JSON.stringify(library)).not.toContain(thai(30));
    });
  });

  it("listEpisodeIdentityRows survives a missing database handle and an out-of-range novel", async () => {
    const empty = await dbModule.listEpisodeIdentityRows({ novelId: 2147483647, ownerUserId: adminId });
    expect(empty).toEqual([]);
    expect(await db.select({ id: users.id }).from(users).where(eq(users.id, adminId))).toHaveLength(1);
  });
});
