// IPE-APP-HEAP-01 - router wiring for the procedures that used to load
// `episodes.content` they never returned.
//
// The data access is covered by services/novelEpisodeCatalogService.test.ts
// and the real-database equivalence by novelEpisodesHeapSafety.integration
// .test.ts. These tests pin the wiring: which loader each procedure calls,
// which it must never call again, and what it derives from the rows it gets.
import { afterEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";
import type { episodes } from "../drizzle/schema";
import * as db from "./db";
import * as leaseService from "./services/readingLease";
import * as readerService from "./services/readerService";
import * as catalog from "./services/novelEpisodeCatalogService";
import * as packageOwnership from "./services/packageOwnershipService";

type AuthenticatedUser = NonNullable<TrpcContext["user"]>;

function contextFor(user: Pick<AuthenticatedUser, "id" | "role"> | null): TrpcContext {
  return {
    user: user ? ({ ...user } as AuthenticatedUser) : null,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => {} } as TrpcContext["res"],
    authSession: null,
    authSessionExpiresAt: null,
  };
}

const PUBLISHED_AT = new Date("2026-11-01T00:00:00.000Z");

/** A full episode row as the stream delivers it - `content` included. */
function episodeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 50297,
    novelId: 831,
    episodeNumber: "001",
    title: "ตอนที่ 1",
    description: null,
    contentFormat: "plain_text",
    saleMode: "chapter",
    price: "0.00",
    isFree: true,
    isPublished: true,
    publishedAt: PUBLISHED_AT,
    firstPublishedAt: PUBLISHED_AT,
    sortOrder: 1,
    wordCount: 1200,
    fileUrl: null,
    fileSize: null,
    fileMimeType: null,
    createdAt: PUBLISHED_AT,
    updatedAt: PUBLISHED_AT,
    content: "ข้อความ",
    ...overrides,
  };
}

/** Four rows of one novel: free chapter, paid package, paid chapter without text, staged row. */
function novelRows() {
  return [
    episodeRow({ id: 1, episodeNumber: "001", title: "free" }),
    episodeRow({ id: 2, episodeNumber: "002 - 020", title: "package", saleMode: "package", isFree: false, price: "99.00", content: "บทที่ 1 แรก\nprose\n" }),
    episodeRow({ id: 3, episodeNumber: "003", title: "paid, no text", isFree: false, price: "25.00", content: null }),
    episodeRow({ id: 4, episodeNumber: "004", title: "staged", isPublished: false, publishedAt: null, firstPublishedAt: null, content: "never leaves the stream" }),
  ];
}

const PACKAGE_TOC = [{ chapterNumber: "1", title: "บทที่ 1 แรก", lineIndex: 0 }];

/** Stands in for the stream: feeds the router's reducer the full rows, one at a time. */
function mockStream(rows: ReturnType<typeof episodeRow>[]) {
  const reduced: unknown[] = [];
  const stream = vi
    .spyOn(catalog, "streamNovelEpisodeRows")
    .mockImplementation(async (_novelId: number, reduce: (row: typeof episodes.$inferSelect) => unknown) => {
      const kept = [];
      for (const row of rows) {
        const entry = reduce(row as typeof episodes.$inferSelect);
        kept.push(entry);
        reduced.push(entry);
      }
      return kept;
    });
  return { stream, reduced };
}

describe("IPE-APP-HEAP-01 novels.episodes wiring", () => {
  afterEach(() => vi.restoreAllMocks());

  it("builds the anonymous TOC by reducing one streamed row at a time, and never buffers the novel", async () => {
    const { stream, reduced } = mockStream(novelRows());
    const novelWide = vi.spyOn(db, "getEpisodesByNovelId");
    const lease = vi.spyOn(leaseService, "evaluatePaidRead").mockResolvedValue({ allowed: true });

    const result = await appRouter.createCaller(contextFor(null)).novels.episodes({ novelId: 831 });

    // One streamed read for the novel; the buffering loader must never be reachable from the TOC again.
    expect(stream).toHaveBeenCalledTimes(1);
    expect(stream.mock.calls[0][0]).toBe(831);
    expect(typeof stream.mock.calls[0][1]).toBe("function");
    expect(novelWide).not.toHaveBeenCalled();

    // Staged rows stay invisible, as before.
    expect(result.map((episode) => episode.id)).toEqual([1, 2, 3]);
    const [free, pkg, paid, ...rest] = result;
    expect(rest).toEqual([]);

    // Nothing text-shaped is returned - not even from the reducer, which is
    // the last place the text exists.
    for (const entry of [...reduced, ...result]) {
      expect(entry).not.toHaveProperty("content");
    }
    for (const episode of result) {
      expect(typeof episode.hasContent).toBe("boolean");
    }

    expect(free).toMatchObject({
      isFree: true,
      hasPurchased: false,
      isPurchased: false,
      coveredByOwnedPackage: false,
      hasPaidPurchase: false,
      canRead: true,
      hasContent: true,
      hasLegacyFile: false,
      saleMode: "chapter",
      saleType: "chapter",
      packageToc: [],
      packageChapterCount: 0,
      fileUrl: null,
      adminCanPreview: false,
      progressPercent: null,
      currentChapterNumber: null,
      currentChapterTitle: null,
    });
    expect(pkg).toMatchObject({
      isFree: false,
      hasPurchased: false,
      canRead: false,
      hasContent: true,
      saleMode: "package",
      saleType: "package",
      packageToc: PACKAGE_TOC,
      packageChapterCount: 1,
      fileUrl: null,
    });
    expect(paid).toMatchObject({ isFree: false, canRead: false, hasContent: false, packageToc: [], fileUrl: null });
    // The reading lease is still consulted only for rows the caller can read.
    expect(lease).toHaveBeenCalledTimes(1);
    expect(lease.mock.calls[0][0]).toMatchObject({ user: null, isFree: true, autoAcquire: false });
  });

  it("keeps the entitlement enrichment: a reader's purchases, package coverage and progress drive the flags", async () => {
    mockStream(novelRows());
    vi.spyOn(leaseService, "evaluatePaidRead").mockResolvedValue({ allowed: true });
    vi.spyOn(db, "getReadingProgressBatch").mockResolvedValue(
      new Map([[3, { progressPercent: 40, currentChapterNumber: "003", currentChapterTitle: "paid, no text" }]])
    );
    vi.spyOn(packageOwnership, "getChapterIdsCoveredByOwnedPackages").mockResolvedValue(new Set([2]));
    vi.spyOn(packageOwnership, "getPaidEpisodeIds").mockResolvedValue(new Set([3]));
    const purchased = vi.spyOn(readerService, "hasPurchasedEpisode").mockImplementation(async (_userId, episodeId) => episodeId === 3);

    const result = await appRouter.createCaller(contextFor({ id: 50, role: "user" })).novels.episodes({ novelId: 831 });
    const byId = new Map(result.map((episode) => [episode.id, episode]));

    // Entitlement is still per-row purchase records only.
    expect(purchased.mock.calls.map((call) => call[1])).toEqual([1, 2, 3]);
    expect(byId.get(2)).toMatchObject({ hasPurchased: false, isPurchased: false, coveredByOwnedPackage: true, canRead: true, hasPaidPurchase: false });
    expect(byId.get(3)).toMatchObject({
      hasPurchased: true,
      isPurchased: true,
      coveredByOwnedPackage: false,
      hasPaidPurchase: true,
      canRead: true,
      progressPercent: 40,
      currentChapterNumber: "003",
      currentChapterTitle: "paid, no text",
    });
    // No admin, so nothing is previewable.
    expect([...byId.values()].every((episode) => episode.adminCanPreview === false)).toBe(true);
  });
});

describe("IPE-APP-HEAP-01 admin.getAllEpisodes wiring", () => {
  afterEach(() => vi.restoreAllMocks());

  const identityRows = [
    { id: 9, novelId: 581, episodeNumber: "001", title: "t", saleMode: "chapter", isPublished: true, isFree: false, price: "25.00" },
  ];

  function mockIdentity() {
    vi.spyOn(db, "getCompletedAccountMergeForSource").mockResolvedValue(undefined as any);
    return vi.spyOn(db, "listEpisodeIdentityRows").mockResolvedValue(identityRows as any);
  }

  it("scopes to the requested novel for an admin and returns the identity rows as-is", async () => {
    const identity = mockIdentity();
    const novelWide = vi.spyOn(db, "getEpisodesByNovelId");
    const caller = appRouter.createCaller(contextFor({ id: 1, role: "admin" }));

    expect(await caller.admin.getAllEpisodes({ novelId: 581 })).toEqual(identityRows);

    expect(identity).toHaveBeenCalledTimes(1);
    expect(identity.mock.calls[0][0]).toEqual({ novelId: 581, ownerUserId: undefined });
    expect(novelWide).not.toHaveBeenCalled();
  });

  it("lets an admin omit the novel and read the whole catalog's identity rows", async () => {
    const identity = mockIdentity();
    await appRouter.createCaller(contextFor({ id: 1, role: "admin" })).admin.getAllEpisodes();
    expect(identity.mock.calls[0][0]).toEqual({ novelId: undefined, ownerUserId: undefined });
  });

  it("always restricts an author to their own novels, with or without a novelId", async () => {
    const identity = mockIdentity();
    const author = appRouter.createCaller(contextFor({ id: 3, role: "author" }));

    await author.admin.getAllEpisodes();
    await author.admin.getAllEpisodes({ novelId: 11 });

    expect(identity.mock.calls.map((call) => call[0])).toEqual([
      { novelId: undefined, ownerUserId: 3 },
      { novelId: 11, ownerUserId: 3 },
    ]);
  });

  it("still refuses ordinary users and rejects an invalid novelId", async () => {
    mockIdentity();
    const user = appRouter.createCaller(contextFor({ id: 50, role: "user" }));
    await expect(user.admin.getAllEpisodes()).rejects.toMatchObject({ code: "FORBIDDEN" });

    const admin = appRouter.createCaller(contextFor({ id: 1, role: "admin" }));
    for (const input of [{ novelId: 0 }, { novelId: -5 }, { novelId: "581" }, { novelId: 1.5 }]) {
      await expect(admin.admin.getAllEpisodes(input as any)).rejects.toBeInstanceOf(TRPCError);
    }
  });
});

describe("IPE-APP-HEAP-01 cart wiring", () => {
  afterEach(() => vi.restoreAllMocks());

  it("enriches cart items from content-free episode rows", async () => {
    vi.spyOn(db, "getOrCreateCart").mockResolvedValue({ id: 7, userId: 1 } as any);
    vi.spyOn(db, "getCartItems").mockResolvedValue([{ id: 1, cartId: 7, episodeId: 3, novelId: 831 }] as any);
    const metadata = episodeRow({ id: 3 });
    delete (metadata as Record<string, unknown>).content;
    const byId = vi.spyOn(db, "getEpisodeMetadataById").mockResolvedValue(metadata as any);
    const fullRow = vi.spyOn(db, "getEpisodeById");
    vi.spyOn(db, "getNovelById").mockResolvedValue({ id: 831, title: "n" } as any);

    const result = await appRouter.createCaller(contextFor({ id: 1, role: "admin" })).cart.get();

    expect(fullRow).not.toHaveBeenCalled();
    expect(byId).toHaveBeenCalledTimes(1);
    expect(byId.mock.calls[0][0]).toBe(3);
    // Exactly the commerce labels, as before - no text, no file reference.
    expect(result.items[0].episode).toEqual({
      id: 3,
      novelId: 831,
      episodeNumber: "001",
      title: "ตอนที่ 1",
      price: "0.00",
      isFree: true,
      saleMode: "chapter",
      isPublished: true,
    });
  });
});
