import { describe, expect, it, vi } from "vitest";
import { InMemoryPluginAuditSink } from "../controlPlane";
import { dispatchPluginMcpRequest, type McpDispatchDependencies, type McpDispatchOutcome } from "./protocol";
import { catalogNovelRevision, episodeEditorRevision } from "../../services/episodeEditorRevision";
import type { CatalogListScope } from "../../authz/catalogAccess";
import {
  PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS,
  PLUGIN_CATALOG_RESPONSE_MAX_BYTES,
  catalogPrincipalTag,
  decodeCatalogScanCursor,
  decodeEpisodeReadCursor,
  encodeCatalogScanCursor,
  encodeEpisodeReadCursor,
  type CatalogNumberingRow,
} from "./catalog";
import {
  handleCatalogCategoryList,
  handleCatalogEpisodeGet,
  handleCatalogEpisodeList,
  handleCatalogEpisodeRead,
  handleCatalogEpisodeScan,
  handleCatalogNovelGet,
  handleCatalogNovelList,
  type CatalogToolDeps,
} from "./catalogHandlers";

// Unit coverage of the 002B handlers as pure orchestrators: every loader is a
// spy, so these tests pin the ORDER of the guarantees - the caller's role and
// the novel are proven before anything is read, the owner filter comes from
// the role and never from the arguments, an episode must belong to its novel,
// typed statuses by error code only, and no answer carries text or a file
// reference it should not - without a database. The same guarantees are
// proven end to end over HTTP + OAuth in catalogTools.integration.test.ts.

const PRINCIPAL = { userId: 42, clientId: "plg_client" };
const NOVEL = 9;
const EPISODE = 41;

/** Sentinels that must never leave the catalog layer in a list or a projection. */
const TEXT_SENTINEL = "เนื้อหาลับ-TEXT-SENTINEL";
const FILE_SENTINEL = "https://r2.example/private/episode.pdf?X-Amz-Signature=FILE-SENTINEL";
const COVER_SENTINEL = "https://storage.example/cover?token=COVER-SENTINEL";

const CREATED = new Date("2026-12-01T00:00:00.000Z");
const UPDATED = new Date("2026-12-02T03:04:05.000Z");

function novelRow(overrides: Record<string, unknown> = {}) {
  return {
    id: NOVEL,
    title: "นิยายทดสอบ",
    slug: "test-novel-9",
    author: "นักเขียน",
    description: "เรื่องย่อ",
    coverImageUrl: COVER_SENTINEL,
    authorUserId: 42,
    status: "ongoing",
    publicationStatus: "published",
    storyStatus: "ongoing",
    createdAt: CREATED,
    updatedAt: UPDATED,
    episodeCount: 3,
    draftCount: 1,
    publishedCount: 2,
    packageCount: 1,
    ...overrides,
  };
}

function episodeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: EPISODE,
    novelId: NOVEL,
    episodeNumber: "1",
    title: "บทที่ 1",
    description: "คำโปรย",
    isFree: false,
    price: "45.00",
    fileUrl: FILE_SENTINEL,
    fileSize: 1234,
    fileMimeType: "application/pdf",
    content: TEXT_SENTINEL,
    contentFormat: "plain_text",
    saleMode: "chapter",
    isPublished: true,
    publishedAt: UPDATED,
    wordCount: 100,
    sortOrder: 1,
    createdAt: CREATED,
    updatedAt: UPDATED,
    ...overrides,
  };
}

/** What server/db.ts getAdminEpisodesList returns: flags measured in SQL, never the text. */
function listRow(overrides: Record<string, unknown> = {}) {
  return {
    id: EPISODE,
    novelId: NOVEL,
    novelTitle: "นิยายทดสอบ",
    episodeNumber: "1",
    title: "บทที่ 1",
    description: "คำโปรย",
    price: "45.00",
    isFree: false,
    saleMode: "chapter",
    isPublished: true,
    publishedAt: UPDATED,
    sortOrder: 1,
    wordCount: 100,
    createdAt: CREATED,
    updatedAt: UPDATED,
    hasContent: 1,
    contentLength: 300,
    hasLegacyFile: 0,
    splitOriginRanges: [],
    ...overrides,
  };
}

function numberingRow(id: number, episodeNumber: string, overrides: Partial<CatalogNumberingRow> = {}): CatalogNumberingRow {
  return { id, episodeNumber, saleMode: "chapter", isPublished: true, hasLegacyFile: false, ...overrides };
}

const STATS = { episodeCount: 3, packageCount: 1, chapterCount: 2, publishedCount: 2, draftCount: 1 };

/** A spy that answers every call with the same catalog scope. */
function scopeOf(scope: CatalogListScope) {
  return vi.fn(async (): Promise<CatalogListScope> => scope);
}

/** Every dependency is a spy with a successful default; `overrides` replace single ones. */
function fakeDeps(overrides: Partial<CatalogToolDeps> = {}): CatalogToolDeps {
  return {
    resolveCatalogScope: scopeOf({ kind: "all" }),
    assertNovelVisible: vi.fn(async () => undefined),
    listNovels: vi.fn(async (input: { page: number; pageSize: number }) => ({
      novels: [novelRow()],
      total: 1,
      page: input.page,
      pageSize: input.pageSize,
      totalPages: 1,
    })),
    getNovel: vi.fn(async () => novelRow()),
    getNovelStats: vi.fn(async () => STATS),
    getNovelCategories: vi.fn(async () => [{ category: { id: 3, name: "โรแมนซ์", slug: "romance", description: "หมวด" } }]),
    listCategories: vi.fn(async (input: { page: number; pageSize: number }) => ({
      categories: [{ id: 3, name: "โรแมนซ์", slug: "romance" }],
      total: 1,
      page: input.page,
      pageSize: input.pageSize,
      totalPages: 1,
    })),
    listEpisodes: vi.fn(async (input: { page: number; pageSize: number }) => ({
      episodes: [listRow()],
      total: 1,
      page: input.page,
      pageSize: input.pageSize,
      totalPages: 1,
    })),
    getEpisode: vi.fn(async () => episodeRow()),
    listNumberingRows: vi.fn(async () => [numberingRow(1, "1"), numberingRow(2, "2")]),
    listPackageMappings: vi.fn(async () => []),
    ...overrides,
  };
}

function serviceCalls(deps: CatalogToolDeps): number {
  let count = 0;
  for (const key of Object.keys(deps)) {
    const calls = (deps[key as keyof CatalogToolDeps] as unknown as { mock?: { calls?: unknown[] } }).mock?.calls;
    if (calls) count += calls.length;
  }
  return count;
}

const readCalls = (deps: CatalogToolDeps, key: keyof CatalogToolDeps) =>
  (deps[key] as unknown as { mock: { calls: unknown[][] } }).mock.calls;

const serialized = (value: unknown) => JSON.stringify(value);

// ---------------------------------------------------------------------------
// access: current role first, then the novel
// ---------------------------------------------------------------------------

describe("002B handlers - who may read what", () => {
  it("an admin lists the whole catalog: no owner filter reaches the query", async () => {
    const deps = fakeDeps();
    const outcome = await handleCatalogNovelList(PRINCIPAL, {}, deps);
    expect(outcome).toMatchObject({ status: "ok", value: { visibleScope: "all", novels: [{ novelId: NOVEL }], total: 1, page: 1, pageSize: 50 } });
    expect(readCalls(deps, "listNovels")[0]?.[0]).toEqual({ page: 1, pageSize: 50 });
  });

  it("an author lists only their own novels: the owner id is the one the database role resolved", async () => {
    const deps = fakeDeps({ resolveCatalogScope: scopeOf({ kind: "owned", ownerUserId: 77 }) });
    const outcome = await handleCatalogNovelList({ userId: 77, clientId: "c" }, { pageSize: 10 }, deps);
    expect(outcome).toMatchObject({ status: "ok", value: { visibleScope: "owned" } });
    expect(readCalls(deps, "listNovels")[0]?.[0]).toEqual({ page: 1, pageSize: 10, ownerUserId: 77 });
    // The same for one novel's episodes.
    await handleCatalogEpisodeList({ userId: 77, clientId: "c" }, { novelId: NOVEL }, deps);
    expect(readCalls(deps, "listEpisodes")[0]?.[0]).toEqual({ novelId: NOVEL, page: 1, pageSize: 50, ownerUserId: 77 });
  });

  it("an account without catalog access is denied before anything is read - on every tool", async () => {
    for (const run of [
      (deps: CatalogToolDeps) => handleCatalogNovelList(PRINCIPAL, {}, deps),
      (deps: CatalogToolDeps) => handleCatalogNovelGet(PRINCIPAL, { novelId: NOVEL }, deps),
      (deps: CatalogToolDeps) => handleCatalogCategoryList(PRINCIPAL, {}, deps),
      (deps: CatalogToolDeps) => handleCatalogEpisodeList(PRINCIPAL, { novelId: NOVEL }, deps),
      (deps: CatalogToolDeps) => handleCatalogEpisodeGet(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps),
      (deps: CatalogToolDeps) => handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps),
      (deps: CatalogToolDeps) => handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, deps),
    ]) {
      const deps = fakeDeps({ resolveCatalogScope: scopeOf({ kind: "none" }) });
      expect(await run(deps)).toEqual({ status: "denied", reason: "CATALOG_FORBIDDEN" });
      // Only the role was read.
      expect(serviceCalls(deps)).toBe(1);
      expect(deps.assertNovelVisible).not.toHaveBeenCalled();
      expect(deps.getEpisode).not.toHaveBeenCalled();
    }
  });

  it("the role is resolved on every call, from the user id of the token - never kept from an earlier call", async () => {
    let scope: CatalogListScope = { kind: "all" };
    const deps = fakeDeps({
      resolveCatalogScope: vi.fn(async (): Promise<CatalogListScope> => scope),
      getEpisode: vi.fn(async () => episodeRow()),
    });
    expect(await handleCatalogEpisodeGet(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps)).toMatchObject({ status: "ok" });
    // Downgraded to author who does not own the novel: NOT_FOUND, and no episode is read.
    scope = { kind: "owned", ownerUserId: 42 };
    (deps.assertNovelVisible as unknown as { mockImplementation: (fn: () => Promise<never>) => void }).mockImplementation(async () => {
      throw { code: "NOT_FOUND" };
    });
    expect(await handleCatalogEpisodeGet(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps)).toEqual({ status: "not_found" });
    expect(readCalls(deps, "getEpisode")).toHaveLength(1);
    // Downgraded to a plain account: denied.
    scope = { kind: "none" };
    expect(await handleCatalogEpisodeGet(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps)).toEqual({
      status: "denied",
      reason: "CATALOG_FORBIDDEN",
    });
    expect(readCalls(deps, "resolveCatalogScope")).toHaveLength(3);
    expect(readCalls(deps, "resolveCatalogScope").map(call => call[0])).toEqual([42, 42, 42]);
  });

  it("a novel outside the caller's scope is the same NOT_FOUND as a novel that does not exist", async () => {
    const notOwned = fakeDeps({
      resolveCatalogScope: scopeOf({ kind: "owned", ownerUserId: 42 }),
      assertNovelVisible: vi.fn(async () => Promise.reject({ code: "NOT_FOUND", message: "Novel not found" })),
    });
    const missing = fakeDeps({ getNovel: vi.fn(async () => undefined) });
    const foreign = await handleCatalogNovelGet(PRINCIPAL, { novelId: NOVEL }, notOwned);
    const absent = await handleCatalogNovelGet(PRINCIPAL, { novelId: 12345 }, missing);
    expect(foreign).toEqual(absent);
    expect(absent).toEqual({ status: "not_found" });
    // The proof comes first: the novel row is never read for a foreign novel.
    expect(notOwned.getNovel).not.toHaveBeenCalled();
    expect(notOwned.getNovelCategories).not.toHaveBeenCalled();
    expect(notOwned.getNovelStats).not.toHaveBeenCalled();
  });

  it("the proof of the novel runs for every episode tool, before the episode row is touched", async () => {
    for (const run of [
      (deps: CatalogToolDeps) => handleCatalogEpisodeGet(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps),
      (deps: CatalogToolDeps) => handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps),
      (deps: CatalogToolDeps) => handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, deps),
    ]) {
      const order: string[] = [];
      const deps = fakeDeps({
        resolveCatalogScope: vi.fn(async () => {
          order.push("role");
          return { kind: "all" as const };
        }),
        assertNovelVisible: vi.fn(async () => {
          order.push("novel");
        }),
        getEpisode: vi.fn(async () => {
          order.push("episode");
          return episodeRow();
        }),
        listNumberingRows: vi.fn(async () => {
          order.push("rows");
          return [];
        }),
      });
      await run(deps);
      expect(order.slice(0, 2)).toEqual(["role", "novel"]);
      expect(readCalls(deps, "assertNovelVisible")[0]).toEqual([42, NOVEL]);
    }
  });

  it("an access failure that is neither NOT_FOUND nor FORBIDDEN is a sanitized server error", async () => {
    const deps = fakeDeps({
      assertNovelVisible: vi.fn(async () => Promise.reject(new Error("ER_ACCESS_DENIED: host 10.0.0.1"))),
    });
    expect(await handleCatalogNovelGet(PRINCIPAL, { novelId: NOVEL }, deps)).toEqual({ status: "server_error" });
    expect(deps.getNovel).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// catalog.novel.get / catalog.category.list
// ---------------------------------------------------------------------------

describe("catalog.novel.get", () => {
  it("returns the novel's metadata, categories and statistics - archived ones included - and nothing else", async () => {
    const row = novelRow({ publicationStatus: "archived" });
    const deps = fakeDeps({ getNovel: vi.fn(async () => row) });
    const outcome = await handleCatalogNovelGet(PRINCIPAL, { novelId: NOVEL }, deps);
    expect(outcome).toEqual({
      status: "ok",
      value: {
        novelId: NOVEL,
        title: "นิยายทดสอบ",
        author: "นักเขียน",
        slug: "test-novel-9",
        description: "เรื่องย่อ",
        publicationStatus: "archived",
        storyStatus: "ongoing",
        categories: [{ categoryId: 3, name: "โรแมนซ์", slug: "romance" }],
        stats: STATS,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-02T03:04:05.000Z",
        // IPE-PLUGIN-002C: the hash of the whole row as read - the expectedRevision of catalog.novel.update_draft.
        // R1: and of the categories, which that write can change too.
        revision: catalogNovelRevision(row, [3]),
      },
    });
    const text = serialized(outcome);
    expect(text).not.toContain(COVER_SENTINEL);
    expect(text).not.toContain("authorUserId");
    expect(text).not.toContain("coverImageUrl");
    expect(deps.getNovelCategories).toHaveBeenCalledWith(NOVEL);
    expect(deps.getNovelStats).toHaveBeenCalledWith(NOVEL);
  });

  it("R1: the categories are part of the revision - the same row with other categories reports another one", async () => {
    const row = novelRow({ publicationStatus: "archived" });
    const revisionOf = async (categories: Array<{ id: number; name: string; slug: string }>) => {
      const outcome = await handleCatalogNovelGet(
        PRINCIPAL,
        { novelId: NOVEL },
        fakeDeps({ getNovel: vi.fn(async () => row), getNovelCategories: vi.fn(async () => categories.map(category => ({ category }))) })
      );
      if (outcome.status !== "ok") throw new Error("expected the novel");
      return outcome.value.revision;
    };
    expect(await revisionOf([{ id: 3, name: "โรแมนซ์", slug: "romance" }])).toBe(catalogNovelRevision(row, [3]));
    expect(await revisionOf([{ id: 5, name: "แฟนตาซี", slug: "fantasy" }, { id: 3, name: "โรแมนซ์", slug: "romance" }])).toBe(
      catalogNovelRevision(row, [3, 5])
    );
    expect(await revisionOf([])).toBe(catalogNovelRevision(row, []));
  });
});

describe("catalog.category.list", () => {
  it("pages the category reference list", async () => {
    const deps = fakeDeps();
    const outcome = await handleCatalogCategoryList(PRINCIPAL, { page: 2, pageSize: 25 }, deps);
    expect(outcome).toEqual({
      status: "ok",
      value: { categories: [{ categoryId: 3, name: "โรแมนซ์", slug: "romance" }], total: 1, page: 2, pageSize: 25, totalPages: 1 },
    });
    expect(readCalls(deps, "listCategories")[0]).toEqual([{ page: 2, pageSize: 25 }]);
  });
});

// ---------------------------------------------------------------------------
// lists and metadata: content flags, never text
// ---------------------------------------------------------------------------

describe("content flags without content", () => {
  it("catalog.novel.list carries summaries - counts, no description, no owner, no cover", async () => {
    const deps = fakeDeps();
    const outcome = await handleCatalogNovelList(PRINCIPAL, { search: "ทดสอบ", publicationStatus: "archived", storyStatus: "finished" }, deps);
    expect(outcome).toMatchObject({
      status: "ok",
      value: {
        novels: [
          {
            novelId: NOVEL,
            title: "นิยายทดสอบ",
            author: "นักเขียน",
            slug: "test-novel-9",
            publicationStatus: "published",
            storyStatus: "ongoing",
            episodeCount: 3,
            publishedCount: 2,
            draftCount: 1,
            packageCount: 1,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-02T03:04:05.000Z",
          },
        ],
      },
    });
    const text = serialized(outcome);
    for (const forbidden of ["description", "authorUserId", "coverImageUrl", COVER_SENTINEL]) {
      expect(text, forbidden).not.toContain(forbidden);
    }
    // The filters reach the catalog query under its own names.
    expect(readCalls(deps, "listNovels")[0]?.[0]).toEqual({
      search: "ทดสอบ",
      publication: "archived",
      story: "finished",
      page: 1,
      pageSize: 50,
    });
  });

  it("catalog.episode.list carries the metadata and the content FLAGS - never the text, a file reference or a blurb", async () => {
    const deps = fakeDeps({
      listEpisodes: vi.fn(async (input: { page: number; pageSize: number }) => ({
        episodes: [listRow(), listRow({ id: 42, episodeNumber: "2 - 5", title: "แพ็ก", saleMode: "package", hasContent: 0, contentLength: 0, hasLegacyFile: 1, isPublished: false })],
        total: 2,
        page: input.page,
        pageSize: input.pageSize,
        totalPages: 1,
      })),
    });
    const outcome = await handleCatalogEpisodeList(PRINCIPAL, { novelId: NOVEL, saleMode: "package", isPublished: false, search: "แพ็ก" }, deps);
    expect(outcome).toMatchObject({
      status: "ok",
      value: {
        novelId: NOVEL,
        total: 2,
        page: 1,
        pageSize: 50,
        totalPages: 1,
        episodes: [
          {
            episodeId: EPISODE,
            novelId: NOVEL,
            episodeNumber: "1",
            title: "บทที่ 1",
            saleMode: "chapter",
            isPublished: true,
            isFree: false,
            price: "45.00",
            publishedAt: "2026-12-02T03:04:05.000Z",
            sortOrder: 1,
            wordCount: 100,
            content: { hasContent: true, contentBytes: 300, hasLegacyFile: false },
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-02T03:04:05.000Z",
          },
          {
            episodeId: 42,
            saleMode: "package",
            isPublished: false,
            content: { hasContent: false, contentBytes: 0, hasLegacyFile: true },
          },
        ],
      },
    });
    const text = serialized(outcome);
    for (const forbidden of [TEXT_SENTINEL, FILE_SENTINEL, "fileUrl", "fileSize", "fileMimeType", "description", "novelTitle", "splitOriginRanges"]) {
      expect(text, forbidden).not.toContain(forbidden);
    }
    expect(readCalls(deps, "listEpisodes")[0]?.[0]).toEqual({ novelId: NOVEL, search: "แพ็ก", isPublished: false, saleMode: "package", page: 1, pageSize: 50 });
  });

  it("catalog.episode.get carries the safe metadata, the content flags measured on the row and the editorRevision", async () => {
    const deps = fakeDeps({ getEpisode: vi.fn(async () => episodeRow()) });
    const outcome = await handleCatalogEpisodeGet(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps);
    expect(outcome).toMatchObject({
      status: "ok",
      value: {
        episodeId: EPISODE,
        novelId: NOVEL,
        description: "คำโปรย",
        contentFormat: "plain_text",
        content: { hasContent: true, contentChars: TEXT_SENTINEL.length, hasLegacyFile: true },
        editorRevision: episodeEditorRevision(episodeRow()),
      },
    });
    const text = serialized(outcome);
    for (const forbidden of [TEXT_SENTINEL, FILE_SENTINEL, "fileUrl", "fileSize", "fileMimeType"]) {
      expect(text, forbidden).not.toContain(forbidden);
    }
  });

  it("an episode of another novel is NOT_FOUND for catalog.episode.get - and nothing of it is read into the answer", async () => {
    const deps = fakeDeps({ getEpisode: vi.fn(async () => episodeRow({ novelId: 777, title: "SECRET TITLE" })) });
    const outcome = await handleCatalogEpisodeGet(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps);
    expect(outcome).toEqual({ status: "not_found" });
    expect(serialized(outcome)).not.toContain("SECRET");
    expect(deps.getNovelStats).not.toHaveBeenCalled();
  });

  it("a missing episode row is NOT_FOUND", async () => {
    for (const empty of [undefined, null]) {
      const deps = fakeDeps({ getEpisode: vi.fn(async () => empty) });
      expect(await handleCatalogEpisodeGet(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps)).toEqual({ status: "not_found" });
    }
  });

  it("saleMode is resolved the way the reader resolves it - a list row and a full row alike", async () => {
    const deps = fakeDeps({
      listEpisodes: vi.fn(async (input: { page: number; pageSize: number }) => ({
        episodes: [
          listRow({ id: 51, episodeNumber: "8 - 10", saleMode: null, hasLegacyFile: 0 }),
          listRow({ id: 52, episodeNumber: "แพ็กเก่า", saleMode: null, hasLegacyFile: 1 }),
          listRow({ id: 53, episodeNumber: "9", saleMode: null, hasLegacyFile: 0 }),
          listRow({ id: 54, episodeNumber: "8 - 10", saleMode: "chapter", hasLegacyFile: 1 }),
        ],
        total: 4,
        page: input.page,
        pageSize: input.pageSize,
        totalPages: 1,
      })),
    });
    const outcome = await handleCatalogEpisodeList(PRINCIPAL, { novelId: NOVEL }, deps);
    if (outcome.status !== "ok") throw new Error("unreachable");
    // No stored mode: a range number or a legacy file makes a package. A
    // stored "chapter" stays a chapter, whatever else the row carries.
    expect((outcome.value.episodes as Array<{ episodeId: number; saleMode: string }>).map(episode => [episode.episodeId, episode.saleMode])).toEqual([
      [51, "package"],
      [52, "package"],
      [53, "chapter"],
      [54, "chapter"],
    ]);

    const full = [
      [episodeRow({ id: 61, episodeNumber: "8 - 10", saleMode: null, fileUrl: null }), "package"],
      [episodeRow({ id: 62, episodeNumber: "แพ็กเก่า", saleMode: null }), "package"],
      [episodeRow({ id: 63, episodeNumber: "9", saleMode: null, fileUrl: null }), "chapter"],
      [episodeRow({ id: 64, episodeNumber: "8 - 10", saleMode: "chapter" }), "chapter"],
    ] as Array<[Record<string, unknown>, string]>;
    for (const entry of full) {
      const single = fakeDeps({ getEpisode: vi.fn(async () => entry[0]) });
      expect(await handleCatalogEpisodeGet(PRINCIPAL, { novelId: NOVEL, episodeId: Number(entry[0].id) }, single)).toMatchObject({
        status: "ok",
        value: { saleMode: entry[1] },
      });
    }
  });
});

// ---------------------------------------------------------------------------
// catalog.episode.read
// ---------------------------------------------------------------------------

describe("catalog.episode.read", () => {
  const TEXT = "ก".repeat(PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS + 500);

  function textDeps(content: unknown, overrides: Partial<CatalogToolDeps> = {}) {
    return fakeDeps({ getEpisode: vi.fn(async () => episodeRow({ content })), ...overrides });
  }

  it("returns the first page of a long episode, with the revision every page repeats and a cursor for the rest", async () => {
    const deps = textDeps(TEXT);
    const outcome = await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps);
    expect(outcome).toMatchObject({
      status: "ok",
      value: {
        novelId: NOVEL,
        episodeId: EPISODE,
        editorRevision: episodeEditorRevision(episodeRow({ content: TEXT })),
        contentFormat: "plain_text",
        content: TEXT.slice(0, PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS),
        offset: 0,
        returned: PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS,
        totalChars: TEXT.length,
        maxChars: PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS,
        hasMore: true,
      },
    });
    const cursor = decodeEpisodeReadCursor((outcome as { value: { nextCursor: string } }).value.nextCursor);
    expect(cursor).toEqual({
      v: 1,
      e: EPISODE,
      o: PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS,
      r: episodeEditorRevision(episodeRow({ content: TEXT })).slice(0, 16),
      p: catalogPrincipalTag(PRINCIPAL, EPISODE),
    });
  });

  it("follows its own cursor to the last page, and the pages re-join into the stored text", async () => {
    const deps = textDeps(TEXT);
    const first = await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE, maxChars: 1000 }, deps);
    let cursor = (first as { value: { nextCursor: string | null } }).value.nextCursor;
    let joined = (first as { value: { content: string } }).value.content;
    for (let page = 0; page < 100 && cursor !== null; page += 1) {
      const next = await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE, cursor, maxChars: 1000 }, deps);
      expect(next.status).toBe("ok");
      if (next.status !== "ok") throw new Error("unreachable");
      joined += next.value.content;
      cursor = next.value.nextCursor;
    }
    expect(joined).toBe(TEXT);
    // 13 pages, and each proved the caller's access to the novel again.
    expect(readCalls(deps, "assertNovelVisible")).toHaveLength(13);
  });

  it("a short episode is one page with no cursor", async () => {
    const deps = textDeps("สั้นๆ");
    expect(await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps)).toMatchObject({
      status: "ok",
      value: { content: "สั้นๆ", returned: 5, totalChars: 5, hasMore: false, nextCursor: null },
    });
    // No text at all is an empty page, not an error.
    const empty = textDeps(null);
    expect(await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, empty)).toMatchObject({
      status: "ok",
      value: { content: "", totalChars: 0, hasMore: false, nextCursor: null },
    });
  });

  it("an episode that changed between two pages is a CONFLICT - the cursor is bound to the episode revision", async () => {
    let stored = episodeRow({ content: TEXT });
    const deps = fakeDeps({ getEpisode: vi.fn(async () => stored) });
    const first = await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps);
    if (first.status !== "ok") throw new Error("unreachable");
    const cursor = first.value.nextCursor as string;

    // The text changed.
    stored = episodeRow({ content: "แก้ไขแล้ว" + TEXT });
    expect(await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE, cursor }, deps)).toEqual({
      status: "conflict",
      code: "EPISODE_CONFLICT",
    });
    // The same text but another persisted field: a different revision too.
    stored = episodeRow({ content: TEXT, price: "55.00" });
    expect(await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE, cursor }, deps)).toEqual({
      status: "conflict",
      code: "EPISODE_CONFLICT",
    });
    // Nothing of the new text leaked with the conflict.
    // Back to the revision the cursor was issued for: it continues.
    stored = episodeRow({ content: TEXT });
    expect(await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE, cursor }, deps)).toMatchObject({
      status: "ok",
      value: { offset: PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS },
    });
  });

  it("a cursor is refused under another user or another OAuth connection, and says nothing about either", async () => {
    const deps = textDeps(TEXT);
    const first = await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps);
    if (first.status !== "ok") throw new Error("unreachable");
    const cursor = first.value.nextCursor as string;
    for (const other of [{ userId: 43, clientId: PRINCIPAL.clientId }, { userId: PRINCIPAL.userId, clientId: "plg_other" }]) {
      expect(await handleCatalogEpisodeRead(other, { novelId: NOVEL, episodeId: EPISODE, cursor }, deps)).toEqual({
        status: "invalid",
        message:
          "The episode cursor is not valid for this episode and this connection. Read the episode again without a cursor.",
      });
    }
    // The same caller with a fresh token (a new authorization is still the same
    // user and client) continues it: the binding is not the token.
    expect(
      await handleCatalogEpisodeRead({ userId: PRINCIPAL.userId, clientId: PRINCIPAL.clientId }, { novelId: NOVEL, episodeId: EPISODE, cursor }, deps)
    ).toMatchObject({ status: "ok" });
  });

  it("a cursor that was not issued by a page is refused: garbage, another episode, a foreign caller tag, or a position past the end", async () => {
    const deps = textDeps(TEXT);
    const first = await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps);
    if (first.status !== "ok") throw new Error("unreachable");
    const issued = decodeEpisodeReadCursor(first.value.nextCursor as string) as Record<string, unknown>;
    const forged = (patch: Record<string, unknown>) => encodeEpisodeReadCursor({ ...issued, ...patch } as never);
    const message =
      "The episode cursor is not valid for this episode and this connection. Read the episode again without a cursor.";
    for (const cursor of [
      "not-a-cursor",
      Buffer.from("null").toString("base64url"),
      forged({ e: EPISODE + 1 }),
      forged({ o: TEXT.length + 1 }),
      forged({ p: "0".repeat(16) }),
      // A revised cursor under the right caller tag is still bound to the
      // revision it names: that is the conflict of the test above.
      encodeEpisodeReadCursor({
        v: 1,
        e: EPISODE,
        o: 1,
        r: issued.r as string,
        p: catalogPrincipalTag({ userId: 43, clientId: PRINCIPAL.clientId }, EPISODE),
      }),
    ]) {
      expect(await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE, cursor }, deps), cursor).toEqual({
        status: "invalid",
        message,
      });
    }
  });

  it("the lineage is proven before the text: an episode of another novel is NOT_FOUND even with a valid cursor", async () => {
    const deps = textDeps(TEXT, { getEpisode: vi.fn(async () => episodeRow({ content: TEXT, novelId: 777 })) });
    const outcome = await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE }, deps);
    expect(outcome).toEqual({ status: "not_found" });
    expect(serialized(outcome)).not.toContain("ก");
  });

  it("a 40,000-code-unit page of Thai text (120 KB) is inside the byte ceiling; an oversized answer is refused, not shipped", async () => {
    expect(40_000 * 3).toBeLessThan(PLUGIN_CATALOG_RESPONSE_MAX_BYTES);
    const deps = textDeps("ก".repeat(40_500));
    const page = await handleCatalogEpisodeRead(PRINCIPAL, { novelId: NOVEL, episodeId: EPISODE, maxChars: 40_000 }, deps);
    expect(page).toMatchObject({ status: "ok", value: { returned: 40_000, totalChars: 40_500, hasMore: true } });
    expect(Buffer.byteLength(serialized(page), "utf8")).toBeLessThan(PLUGIN_CATALOG_RESPONSE_MAX_BYTES);

    // A dependency that answers with something no catalog answer may hold.
    const oversized = fakeDeps({
      listCategories: vi.fn(async () => ({
        categories: [{ id: 3, name: "ก".repeat(300_000), slug: "romance" }, { id: 4, name: "ก".repeat(300_000), slug: "romance-2" }],
        total: 2,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })),
    });
    expect(await handleCatalogCategoryList(PRINCIPAL, {}, oversized)).toEqual({
      status: "invalid",
      message:
        "The answer would be larger than a catalog answer may be. Ask for a smaller page (pageSize) or less text (maxChars).",
    });
  });
});

// ---------------------------------------------------------------------------
// catalog.episode.scan
// ---------------------------------------------------------------------------

describe("catalog.episode.scan", () => {
  /** `pairs` chapters that each have their number twice: one duplicate finding per number. */
  function duplicatedRows(pairs: number): CatalogNumberingRow[] {
    return Array.from({ length: pairs * 2 }, (_, index) => numberingRow(index + 1, String(Math.floor(index / 2) + 1)));
  }

  function packageRows(count: number): CatalogNumberingRow[] {
    return Array.from({ length: count }, (_, index) => numberingRow(index + 1, "1 - 10", { saleMode: "package" }));
  }

  it("reads one more row than its cap, so a novel larger than one scan reads is recognised", async () => {
    const deps = fakeDeps({ listNumberingRows: vi.fn(async () => packageRows(1)) });
    await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, deps);
    expect(readCalls(deps, "listNumberingRows")[0]).toEqual([NOVEL, 10_001]);
  });

  it("a clean novel is complete, with nothing to report and every check run", async () => {
    const deps = fakeDeps();
    const outcome = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, deps);
    expect(outcome).toEqual({
      status: "ok",
      value: {
        novelId: NOVEL,
        counts: { episodes: 3, published: 2, drafts: 1, packages: 1, chapters: 2, mappedChapters: 0 },
        findingCounts: {
          duplicate_number: 0,
          package_overlap: 0,
          missing_range: 0,
          chapter_in_package_unmapped: 0,
          package_without_range: 0,
          non_numeric_number: 0,
        },
        findings: [],
        findingsFrom: 0,
        findingsTruncated: false,
        coverage: {
          status: "complete",
          checks: [
            { name: "episode_numbers", status: "ran", reason: null },
            { name: "package_ranges", status: "ran", reason: null },
            { name: "published_coverage", status: "ran", reason: null },
            { name: "package_mapping", status: "ran", reason: null },
          ],
          scannedEpisodes: 2,
          nextCursor: null,
        },
      },
    });
    // Nothing to map: the mappings are not even read.
    expect(deps.listPackageMappings).not.toHaveBeenCalled();
  });

  it("asks per package whether THAT package opens the chapter: one mapped to another package is reported for the package whose range holds it", async () => {
    // Package "1 - 5" = 1, package "6 - 10" = 2, chapter "3" = 3, chapter "8" = 4.
    const deps = fakeDeps({
      listNumberingRows: vi.fn(async () => [
        numberingRow(1, "1 - 5", { saleMode: "package" }),
        numberingRow(2, "6 - 10", { saleMode: "package" }),
        numberingRow(3, "3"),
        numberingRow(4, "8"),
      ]),
      // Chapter 3 is mapped to "6 - 10" only (ids arrive as the driver returns them).
      listPackageMappings: vi.fn(async () => [{ chapterEpisodeId: 3, packageEpisodeId: "2" }, { chapterEpisodeId: 4, packageEpisodeId: 2 }]),
    });
    const outcome = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, deps);
    expect(outcome).toMatchObject({
      status: "ok",
      value: {
        findingCounts: { chapter_in_package_unmapped: 1, missing_range: 0, package_overlap: 0 },
        counts: { mappedChapters: 2 },
        findings: [
          {
            kind: "chapter_in_package_unmapped",
            severity: "warning",
            episodeIds: [1, 3],
            episodeNumbers: ["1 - 5", "3"],
            range: { start: 1, end: 5 },
            message: '1 chapter lies inside package "1 - 5" (1 - 5) but the package does not open it: 3 (mapped to package "6 - 10").',
          },
        ],
        coverage: { status: "complete", nextCursor: null },
      },
    });
  });

  it("a legacy package - no stored mode, but a range number or a legacy file - is a package to the scan: its mappings are read", async () => {
    const rows = [numberingRow(1, "1 - 3", { saleMode: null }), numberingRow(2, "1"), numberingRow(3, "2"), numberingRow(4, "3")];
    const deps = fakeDeps({
      listNumberingRows: vi.fn(async () => rows),
      listPackageMappings: vi.fn(async () => [{ chapterEpisodeId: 2, packageEpisodeId: 1 }, { chapterEpisodeId: 3, packageEpisodeId: 1 }]),
    });
    const outcome = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, deps);
    expect(readCalls(deps, "listPackageMappings")[0]).toEqual([NOVEL, 20_001]);
    // Chapters 1 and 2 are opened by the legacy package, chapter 3 is not.
    expect(outcome).toMatchObject({
      status: "ok",
      value: { findingCounts: { chapter_in_package_unmapped: 1 }, counts: { mappedChapters: 2 }, coverage: { status: "complete" } },
    });

    // Known by a legacy file alone as well.
    const byFile = fakeDeps({
      listNumberingRows: vi.fn(async () => [numberingRow(1, "1 - 3", { saleMode: null, hasLegacyFile: true }), numberingRow(2, "1"), numberingRow(3, "2"), numberingRow(4, "3")]),
      listPackageMappings: vi.fn(async () => [{ chapterEpisodeId: 2, packageEpisodeId: 1 }, { chapterEpisodeId: 3, packageEpisodeId: 1 }, { chapterEpisodeId: 4, packageEpisodeId: 1 }]),
    });
    expect(await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, byFile)).toMatchObject({
      status: "ok",
      value: { findingCounts: { chapter_in_package_unmapped: 0 }, counts: { mappedChapters: 3 } },
    });

    // Without a package - stored or legacy - the mappings are not read at all.
    const chaptersOnly = fakeDeps({ listNumberingRows: vi.fn(async () => rows.slice(1)) });
    await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, chaptersOnly);
    expect(chaptersOnly.listPackageMappings).not.toHaveBeenCalled();
  });

  it("reports the findings of one answer with their counts, and pages the rest by cursor", async () => {
    // 120 duplicated numbers: two answers of findings.
    const deps = fakeDeps({ listNumberingRows: vi.fn(async () => duplicatedRows(120)) });
    const first = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, deps);
    expect(first).toMatchObject({
      status: "ok",
      value: {
        findingCounts: { duplicate_number: 120 },
        findings: expect.arrayContaining([expect.objectContaining({ kind: "duplicate_number" })]),
        findingsFrom: 0,
        findingsTruncated: true,
        coverage: { status: "partial", nextCursor: expect.any(String), scannedEpisodes: 240 },
      },
    });
    if (first.status !== "ok") throw new Error("unreachable");
    expect(first.value.findings).toHaveLength(100);
    const cursor = first.value.coverage.nextCursor as string;
    const second = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL, cursor }, deps);
    expect(second).toMatchObject({
      status: "ok",
      value: { findingsFrom: 100, findingsTruncated: false, coverage: { status: "complete", nextCursor: null } },
    });
    if (second.status !== "ok") throw new Error("unreachable");
    expect(second.value.findings).toHaveLength(20);
    // Both answers in one order, no finding twice.
    const numbers = first.value.findings.concat(second.value.findings).map(finding => (finding.range as { start: number }).start);
    expect(numbers).toEqual(Array.from({ length: 120 }, (_, index) => index + 1));
    // Every page proved the caller's access to the novel again.
    expect(readCalls(deps, "assertNovelVisible")).toHaveLength(2);
  });

  // The tag of the page is a digest of the whole ordered list, so any change
  // to the novel's episodes - a new chapter, a renumbered one, a deleted one -
  // makes a cursor that was issued before it stale.
  it("a cursor whose list changed is a CONFLICT", async () => {
    let rows = duplicatedRows(120);
    const deps = fakeDeps({ listNumberingRows: vi.fn(async () => rows) });
    const first = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, deps);
    if (first.status !== "ok") throw new Error("unreachable");
    const cursor = first.value.coverage.nextCursor as string;
    // One chapter was renumbered: the list of findings is another one now.
    rows = rows.map((row, index) => (index === 0 ? { ...row, episodeNumber: "999" } : row));
    expect(await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL, cursor }, deps)).toEqual({ status: "conflict", code: "SCAN_CONFLICT" });
  });

  it("refuses a cursor that was not issued by an answer of this novel", async () => {
    const deps = fakeDeps({ listNumberingRows: vi.fn(async () => duplicatedRows(120)) });
    const message = "The scan cursor is not valid. Scan the novel again without a cursor.";
    const first = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, deps);
    if (first.status !== "ok") throw new Error("unreachable");
    const issued = decodeCatalogScanCursor(first.value.coverage.nextCursor as string) as { t: string };
    for (const cursor of [
      "not-a-cursor",
      Buffer.from("null").toString("base64url"),
      encodeCatalogScanCursor({ v: 1, n: NOVEL + 1, o: 100, t: issued.t }),
      // The right list, but a position it does not have.
      encodeCatalogScanCursor({ v: 1, n: NOVEL, o: 120, t: issued.t }),
      // An episode-text cursor is not a scan cursor.
      encodeEpisodeReadCursor({ v: 1, e: EPISODE, o: 1, r: "0".repeat(16), p: "0".repeat(16) }),
    ]) {
      expect(await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL, cursor }, deps), cursor).toEqual({ status: "invalid", message });
    }
  });

  it("never reports complete when a size limit stopped a check", async () => {
    // More episodes than one scan reads.
    const huge = Array.from({ length: 10_001 }, (_, index) => numberingRow(index + 1, "1"));
    const limited = fakeDeps({ listNumberingRows: vi.fn(async () => huge) });
    const outcome = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, limited);
    expect(outcome).toMatchObject({
      status: "ok",
      value: {
        coverage: {
          status: "incomplete",
          scannedEpisodes: 10_000,
          checks: [
            { name: "episode_numbers", status: "partial" },
            { name: "package_ranges", status: "partial" },
            { name: "published_coverage", status: "partial" },
            { name: "package_mapping", status: "partial" },
          ],
        },
      },
    });
    if (outcome.status !== "ok") throw new Error("unreachable");
    for (const check of outcome.value.coverage.checks) {
      expect(check.reason).toContain("more episodes than one scan reads (10000)");
    }
    // ... and nothing is reported that the episodes past the cap could
    // disprove: chapter 2 is among them, so it is not called missing.
    const draftsPast = Array.from({ length: 10_001 - 3 }, (_, index) => numberingRow(index + 3, String(index + 100), { isPublished: false }));
    const hiddenEpisode = fakeDeps({
      listNumberingRows: vi.fn(async () => [numberingRow(1, "1"), numberingRow(2, "3"), ...draftsPast, numberingRow(20_000, "2")]),
    });
    expect(await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, hiddenEpisode)).toMatchObject({
      status: "ok",
      value: {
        findingCounts: { missing_range: 0 },
        findings: [],
        coverage: { status: "incomplete", scannedEpisodes: 10_000, nextCursor: null },
      },
    });

    // More package mappings than one scan reads: only the check that needs
    // them is partial - and the scan is still never "complete".
    const mappings = Array.from({ length: 20_001 }, (_, index) => ({ chapterEpisodeId: index + 1, packageEpisodeId: 999_999 }));
    const manyMappings = fakeDeps({
      listNumberingRows: vi.fn(async () => [numberingRow(1, "1 - 3", { saleMode: "package" }), numberingRow(2, "1")]),
      listPackageMappings: vi.fn(async () => mappings),
    });
    const mappingOutcome = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, manyMappings);
    expect(mappingOutcome).toMatchObject({
      status: "ok",
      value: {
        coverage: {
          status: "incomplete",
          checks: [
            { name: "episode_numbers", status: "ran", reason: null },
            { name: "package_ranges", status: "ran", reason: null },
            { name: "published_coverage", status: "ran", reason: null },
            { name: "package_mapping", status: "partial", reason: expect.stringContaining("more package mappings than one scan reads (20000)") },
          ],
        },
      },
    });
    expect(readCalls(manyMappings, "listPackageMappings")[0]).toEqual([NOVEL, 20_001]);
    // ... and a chapter whose mapping is among the mappings past the cap is
    // not called unmapped.
    const hiddenMapping = fakeDeps({
      listNumberingRows: vi.fn(async () => [numberingRow(1, "1 - 3", { saleMode: "package" }), numberingRow(2, "1"), numberingRow(3, "2")]),
      listPackageMappings: vi.fn(async () => Array.from({ length: 20_001 }, (_, index) => ({ chapterEpisodeId: index < 20_000 ? 2 : 3, packageEpisodeId: 1 }))),
    });
    expect(await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, hiddenMapping)).toMatchObject({
      status: "ok",
      value: {
        findingCounts: { chapter_in_package_unmapped: 0 },
        findings: [],
        counts: { mappedChapters: 1 },
        coverage: {
          status: "incomplete",
          checks: expect.arrayContaining([
            { name: "package_mapping", status: "partial", reason: expect.stringContaining("no unmapped chapter is reported") },
          ]),
        },
      },
    });

    // More overlapping package pairs than one scan compares (65 packages on
    // one range: 2,080 pairs).
    const overlaps = fakeDeps({ listNumberingRows: vi.fn(async () => packageRows(65)) });
    const overlapOutcome = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, overlaps);
    expect(overlapOutcome).toMatchObject({
      status: "ok",
      value: {
        findingCounts: { package_overlap: 2000 },
        coverage: {
          status: "incomplete",
          checks: expect.arrayContaining([{ name: "package_ranges", status: "partial", reason: expect.stringContaining("overlapping package pairs") }]),
        },
      },
    });
  });

  it("incomplete outranks partial: a limited scan with more findings than one answer holds is still never 'complete'", async () => {
    const rows = duplicatedRows(120).concat(Array.from({ length: 10_001 - 240 }, (_, index) => numberingRow(240 + index + 1, String(index))));
    const deps = fakeDeps({ listNumberingRows: vi.fn(async () => rows) });
    const outcome = await handleCatalogEpisodeScan(PRINCIPAL, { novelId: NOVEL }, deps);
    expect(outcome).toMatchObject({ status: "ok", value: { coverage: { status: "incomplete", nextCursor: expect.any(String) } } });
  });
});

// ---------------------------------------------------------------------------
// protocol dispatch with every dependency faked
// ---------------------------------------------------------------------------

function dispatchDeps(catalog: CatalogToolDeps, audit = new InMemoryPluginAuditSink()): McpDispatchDependencies {
  const unused = vi.fn(async () => {
    throw new Error("a non-catalog tool must not be reachable from these tests");
  });
  return {
    auditSink: audit,
    now: () => new Date("2026-12-11T00:00:00.000Z"),
    loadUserDisplay: unused,
    workspaceTools: new Proxy({}, { get: () => unused }) as never,
    editorialTools: new Proxy({}, { get: () => unused }) as never,
    intelligenceTools: new Proxy({}, { get: () => unused }) as never,
    catalogTools: catalog,
    catalogDraftTools: new Proxy({}, { get: () => unused }) as never,
    workspaceBindingTools: new Proxy({}, { get: () => unused }) as never,
  };
}

const principal = (scopes: string[]) => ({
  userId: 42,
  clientId: "plg_client",
  authorizationId: 1,
  scopes,
  tokenId: "d".repeat(64),
  authenticated: true as const,
});

async function call(name: string, args: unknown, scopes: string[], deps: CatalogToolDeps, audit = new InMemoryPluginAuditSink()) {
  const outcome = await dispatchPluginMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    principal(scopes),
    scopes as never,
    dispatchDeps(deps, audit)
  );
  if (outcome.kind !== "response") throw new Error("expected a JSON-RPC response");
  return outcome.body as {
    result?: { content?: Array<{ text?: string }>; structuredContent: unknown; isError: boolean; _meta?: Record<string, unknown> };
    error?: { code: number; message: string; data?: unknown };
  };
}

const CATALOG = ["identity:read", "catalog:read", "episode:read", "episode_content:read"];

describe("002B tools over the MCP protocol (deps faked)", () => {
  it("a call with its own scope succeeds, is audited as allowed, and the audit never holds the arguments", async () => {
    const audit = new InMemoryPluginAuditSink();
    const body = await call("catalog.novel.get", { novelId: NOVEL }, CATALOG, fakeDeps(), audit);
    expect(body.result).toMatchObject({ isError: false, structuredContent: { novelId: NOVEL } });
    expect(audit.records.map(record => [record.eventType, record.actorUserId, record.clientId])).toEqual([["mcp_tool_allowed", 42, "plg_client"]]);
    expect(audit.records[0]?.safeMetadata).toBe(JSON.stringify({ capability: "catalog.novel.get", reason: "ALLOW" }));
    expect(audit.records[0]?.safeMetadata).not.toContain("novelId");
  });

  it("each 002B tool is denied without exactly its own scope, before any loader runs", async () => {
    for (const [name, args, scope] of [
      ["catalog.novel.list", {}, "catalog:read"],
      ["catalog.novel.get", { novelId: NOVEL }, "catalog:read"],
      ["catalog.category.list", {}, "catalog:read"],
      ["catalog.episode.list", { novelId: NOVEL }, "episode:read"],
      ["catalog.episode.get", { novelId: NOVEL, episodeId: EPISODE }, "episode:read"],
      ["catalog.episode.scan", { novelId: NOVEL }, "episode:read"],
      ["catalog.episode.read", { novelId: NOVEL, episodeId: EPISODE }, "episode_content:read"],
    ] as const) {
      const others = ["catalog:read", "episode:read", "episode_content:read"].filter(candidate => candidate !== scope);
      for (const granted of [["identity:read"], others]) {
        const deps = fakeDeps();
        const body = await call(name, args, granted as string[], deps);
        // R4A: the denial is in-band - a failed tool result that carries the
        // challenge of exactly the scope this tool needs, never a JSON-RPC error.
        expect(body, name).toMatchObject({
          result: {
            isError: true,
            structuredContent: { code: "INSUFFICIENT_SCOPE", requiredScope: scope },
            _meta: {
              "mcp/www_authenticate": [
                `'Bearer error="insufficient_scope", scope="${scope}", error_description="Additional scope ${scope} is required to use this tool"'`,
              ],
            },
          },
        });
        expect(body.error, name).toBeUndefined();
        expect(serviceCalls(deps), name).toBe(0);
      }
      // ... and the thirteen scopes of 001B-001E reach none of them.
      const deps = fakeDeps();
      const body = await call(
        name,
        args,
        ["identity:read", "workspace:read", "novel:read", "pack:read", "chapter:read", "draft:read", "draft:write", "checker:read", "checker:run", "story:read", "story:write", "review:read", "review:write"],
        deps
      );
      expect(body, name).toMatchObject({
        result: { isError: true, structuredContent: { code: "INSUFFICIENT_SCOPE", requiredScope: scope } },
      });
      expect(body.error, name).toBeUndefined();
      expect(serviceCalls(deps), name).toBe(0);
    }
  });

  it("an account without catalog access is denied at the protocol level, and nothing is audited about the novel", async () => {
    const audit = new InMemoryPluginAuditSink();
    const deps = fakeDeps({ resolveCatalogScope: scopeOf({ kind: "none" }) });
    const body = await call("catalog.episode.read", { novelId: NOVEL, episodeId: EPISODE }, CATALOG, deps, audit);
    expect(body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32000, message: "Tool call denied.", data: { reason: "CATALOG_FORBIDDEN" } },
    });
    expect(audit.records).toEqual([]);
    expect(deps.getEpisode).not.toHaveBeenCalled();
  });

  it("a novel outside the caller's scope answers the fixed in-band NOT_FOUND and is audited as a tenant miss", async () => {
    const audit = new InMemoryPluginAuditSink();
    const deps = fakeDeps({ assertNovelVisible: vi.fn(async () => Promise.reject({ code: "NOT_FOUND" })) });
    const body = await call("catalog.episode.read", { novelId: NOVEL, episodeId: EPISODE }, CATALOG, deps, audit);
    expect(body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "NOT_FOUND" }], structuredContent: null, isError: true },
    });
    expect(audit.records.map(record => [record.eventType, record.safeMetadata])).toEqual([
      ["mcp_tool_denied", JSON.stringify({ capability: "catalog.episode.read", reason: "TENANT_NOT_FOUND" })],
    ]);
  });

  it("a stale episode cursor is in-band with its code; an invalid cursor names the rule", async () => {
    const audit = new InMemoryPluginAuditSink();
    const conflict = await call(
      "catalog.episode.read",
      { novelId: NOVEL, episodeId: EPISODE, cursor: encodeEpisodeReadCursor({ v: 1, e: EPISODE, o: 5, r: "0".repeat(16), p: catalogPrincipalTag(PRINCIPAL, EPISODE) }) },
      CATALOG,
      fakeDeps(),
      audit
    );
    expect(conflict).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "CONFLICT" }], structuredContent: { code: "EPISODE_CONFLICT" }, isError: true },
    });
    // 002C-R1 records refused WRITES only: a read tool's conflict is still not an audit event.
    expect(audit.records).toEqual([]);

    const invalid = await call(
      "catalog.episode.read",
      { novelId: NOVEL, episodeId: EPISODE, cursor: "not-a-cursor" },
      CATALOG,
      fakeDeps()
    );
    expect(invalid.error).toMatchObject({ code: -32602 });
    expect(invalid.error?.message).toContain("The episode cursor is not valid for this episode and this connection.");
  });

  it("an argument naming an actor is rejected as unknown - actorUserId / ownerUserId are never taken from the call", async () => {
    for (const name of ["catalog.novel.list", "catalog.episode.list", "catalog.episode.read"] as const) {
      const deps = fakeDeps();
      const body = await call(name, { novelId: NOVEL, episodeId: EPISODE, actorUserId: 7, ownerUserId: 7, accessPolicy: "admin" }, CATALOG, deps);
      expect(body.error, name).toMatchObject({ code: -32602 });
      expect(body.error?.message, name).toContain("Tool arguments failed validation.");
      expect(serviceCalls(deps), name).toBe(0);
    }
  });

  it("invalid arguments name the failing argument and stop before any loader", async () => {
    const deps = fakeDeps();
    const body = await call("catalog.episode.read", { novelId: NOVEL, episodeId: EPISODE, maxChars: 40_001 }, CATALOG, deps);
    expect(body.error).toMatchObject({ code: -32602 });
    expect(body.error?.message).toContain("maxChars");
    expect(serviceCalls(deps)).toBe(0);
  });

  it("a failing catalog query is a sanitized protocol error", async () => {
    const body = await call(
      "catalog.novel.list",
      {},
      CATALOG,
      fakeDeps({ listNovels: vi.fn(async () => Promise.reject(new Error("ER_NO_SUCH_TABLE secret"))) })
    );
    expect(body).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "The tool call failed server-side." } });
  });
});
