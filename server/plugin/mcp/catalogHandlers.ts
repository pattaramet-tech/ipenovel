import type {
  PluginCatalogCategorySummary,
  PluginCatalogEpisodeDetail,
  PluginCatalogEpisodePage,
  PluginCatalogEpisodeStats,
  PluginCatalogEpisodeSummary,
  PluginCatalogNovelDetail,
  PluginCatalogNovelSummary,
  PluginCatalogScanResult,
} from "../contracts";
// IPE-PLUGIN-002B reuses the catalog's own definitions: the content-bound
// episode revision of the writer editor, and the single source of truth for
// an episode's content flags.
import { catalogNovelRevision, episodeEditorRevision } from "../../services/episodeEditorRevision";
import { computeContentFlags } from "../../services/readerService";
import type { CatalogListScope } from "../../authz/catalogAccess";
import { mapEditorialServiceError, type EditorialToolStatus } from "./handlers";
import {
  PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS,
  PLUGIN_CATALOG_PAGE_DEFAULT_SIZE,
  PLUGIN_CATALOG_RESPONSE_MAX_BYTES,
  PLUGIN_CATALOG_SCAN_MAX_EPISODES,
  PLUGIN_CATALOG_SCAN_MAX_MAPPINGS,
  PLUGIN_CATALOG_SCAN_MAX_OVERLAP_PAIRS,
  analyzeCatalogEpisodes,
  catalogAnswerBytes,
  catalogPrincipalTag,
  catalogSaleMode,
  cutCatalogFindings,
  cutEpisodeText,
  decodeCatalogScanCursor,
  decodeEpisodeReadCursor,
  emptyFindingCounts,
  encodeCatalogScanCursor,
  encodeEpisodeReadCursor,
  isCharacterBoundary,
  type CatalogChapterMapping,
  type CatalogEpisodeGetArgs,
  type CatalogEpisodeListArgs,
  type CatalogEpisodeReadArgs,
  type CatalogEpisodeScanArgs,
  type CatalogNovelGetArgs,
  type CatalogNovelListArgs,
  type CatalogNumberingRow,
  type CatalogCategoryListArgs,
} from "./catalog";

// IPE-PLUGIN-002B MCP tool handlers - the Website Catalog & Episode Read
// slice.
//
// Same shape as the other plugin handlers: pure orchestrators with every
// loader injected, ACCESS PROVEN FIRST, then the real catalog queries with
// the owner filter the access rule resolved server-side. Two things make this
// slice different from the 001C-001E tools:
//
//  1. Its tenancy is not the workspace membership but the caller's CURRENT
//     database role and author ownership (server/authz/catalogAccess.ts, the
//     rule the author/admin catalog routers use): an admin sees every novel,
//     an author only the novels they own, any other account is DENIED before
//     anything is read, and a novel outside that scope is the same in-band
//     NOT_FOUND as a novel that does not exist. The role is read from the
//     database on every call - a token does not keep the role it was issued
//     under. No tool accepts a user, account or owner selector.
//  2. An episode is addressed by (novelId, episodeId) and must belong to that
//     novel: the lineage is proven before any field of it is read.

type Principal = { userId: number; clientId: string };

/** The owner filter of a catalog list, resolved from the caller's role - never from the arguments. */
type CatalogOwner = { ownerUserId: number | undefined; visibleScope: "all" | "owned" };

export type CatalogToolDeps = {
  /** Current-role catalog scope of a caller: every novel, only their own, or none. */
  resolveCatalogScope: (userId: number) => Promise<CatalogListScope>;
  /** Current-role + ownership proof for ONE novel; throws CatalogAccessError NOT_FOUND / FORBIDDEN. */
  assertNovelVisible: (userId: number, novelId: number) => Promise<void>;
  /** The real catalog queries (server/db.ts), reused verbatim. */
  listNovels: (input: {
    search?: string;
    publication?: "published" | "archived";
    story?: "ongoing" | "finished";
    page: number;
    pageSize: number;
    ownerUserId?: number;
  }) => Promise<unknown>;
  getNovel: (novelId: number) => Promise<unknown>;
  getNovelStats: (novelId: number) => Promise<unknown>;
  getNovelCategories: (novelId: number) => Promise<unknown>;
  listCategories: (input: { page: number; pageSize: number }) => Promise<unknown>;
  listEpisodes: (input: {
    novelId: number;
    search?: string;
    isPublished?: boolean;
    saleMode?: "chapter" | "package";
    page: number;
    pageSize: number;
    ownerUserId?: number;
  }) => Promise<unknown>;
  getEpisode: (episodeId: number) => Promise<unknown>;
  /** Episode METADATA (no text, no file reference) and package mappings of one novel, capped. */
  listNumberingRows: (novelId: number, limit: number) => Promise<unknown>;
  listPackageMappings: (novelId: number, limit: number) => Promise<unknown>;
};

/**
 * A fixed outcome thrown from inside the reads: the episode asked from is not
 * in the novel, or a cursor is not one a page issued. It carries only what
 * the caller is told - never a row, a message from the database or an id.
 */
class CatalogToolOutcome extends Error {
  constructor(readonly outcome: EditorialToolStatus<never>) {
    super();
  }
}

const notFound = () => new CatalogToolOutcome({ status: "not_found" });
const invalid = (message: string) => new CatalogToolOutcome({ status: "invalid", message });
const conflict = (code: string) => new CatalogToolOutcome({ status: "conflict", code });

/**
 * Catalog failures map by ERROR CODE only. The access helpers throw
 * CatalogAccessError("FORBIDDEN" | "NOT_FOUND"): an account without catalog
 * access is denied at the protocol level, and a novel outside its scope is
 * the same in-band NOT_FOUND as one that does not exist. Everything else goes
 * through the shared editorial mapping (never raw DB text).
 */
function mapCatalogError(error: unknown): EditorialToolStatus<never> {
  if (error instanceof CatalogToolOutcome) return error.outcome;
  const code = (error as { code?: string } | null)?.code ?? "";
  if (code === "FORBIDDEN") return { status: "denied", reason: "CATALOG_FORBIDDEN" };
  if (code === "NOT_FOUND") return { status: "not_found" };
  return mapEditorialServiceError(error);
}

const EPISODE_CURSOR_INVALID =
  "The episode cursor is not valid for this episode and this connection. Read the episode again without a cursor.";
const SCAN_CURSOR_INVALID = "The scan cursor is not valid. Scan the novel again without a cursor.";
const ANSWER_TOO_LARGE =
  "The answer would be larger than a catalog answer may be. Ask for a smaller page (pageSize) or less text (maxChars).";

/** Runs the reads, then applies the one size ceiling every catalog answer shares. */
async function answer<T>(run: () => Promise<T>): Promise<EditorialToolStatus<T>> {
  try {
    const value = await run();
    if (catalogAnswerBytes(value) > PLUGIN_CATALOG_RESPONSE_MAX_BYTES) {
      return { status: "invalid", message: ANSWER_TOO_LARGE };
    }
    return { status: "ok", value };
  } catch (error) {
    return mapCatalogError(error);
  }
}

/** The caller's current-role scope of the catalog as a list filter. */
function ownerOf(scope: CatalogListScope): CatalogOwner | null {
  if (scope.kind === "all") return { ownerUserId: undefined, visibleScope: "all" };
  if (scope.kind === "owned") return { ownerUserId: scope.ownerUserId, visibleScope: "owned" };
  return null;
}

/** A catalog LIST (no single novel to prove): an account without catalog access is denied before anything is read. */
async function withCatalogScope<T>(
  principal: Principal,
  deps: CatalogToolDeps,
  run: (owner: CatalogOwner) => Promise<T>
): Promise<EditorialToolStatus<T>> {
  try {
    const owner = ownerOf(await deps.resolveCatalogScope(principal.userId));
    if (!owner) return { status: "denied", reason: "CATALOG_FORBIDDEN" };
    return await answer(() => run(owner));
  } catch (error) {
    return mapCatalogError(error);
  }
}

/** ONE novel: the scope, then the current-role + ownership proof of the novel, then the reads. */
async function withCatalogNovel<T>(
  principal: Principal,
  novelId: number,
  deps: CatalogToolDeps,
  run: (owner: CatalogOwner) => Promise<T>
): Promise<EditorialToolStatus<T>> {
  try {
    const owner = ownerOf(await deps.resolveCatalogScope(principal.userId));
    if (!owner) return { status: "denied", reason: "CATALOG_FORBIDDEN" };
    await deps.assertNovelVisible(principal.userId, novelId);
    return await answer(() => run(owner));
  } catch (error) {
    return mapCatalogError(error);
  }
}

function row(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as unknown[]).map(row) : [];
}

function nullableText(value: unknown): string | null {
  return value === undefined || value === null ? null : String(value);
}

function nullableNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Dates as the other plugin tools return them: a driver Date as ISO-8601, anything else only as the text it already is. */
function instant(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return typeof value === "number" ? null : nullableText(value);
}

/** What MySQL returns for a boolean expression: 1 / 0, true / false, or the same as text. */
function flag(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

// ---------------------------------------------------------------------------
// catalog.novel.list / catalog.novel.get / catalog.category.list
// ---------------------------------------------------------------------------

function projectNovelSummary(value: unknown): PluginCatalogNovelSummary {
  const novel = row(value);
  return {
    novelId: Number(novel.id),
    title: String(novel.title ?? ""),
    author: nullableText(novel.author),
    slug: String(novel.slug ?? ""),
    publicationStatus: novel.publicationStatus === "archived" ? "archived" : "published",
    storyStatus: novel.storyStatus === "finished" ? "finished" : "ongoing",
    episodeCount: Number(novel.episodeCount ?? 0),
    publishedCount: Number(novel.publishedCount ?? 0),
    draftCount: Number(novel.draftCount ?? 0),
    packageCount: Number(novel.packageCount ?? 0),
    createdAt: instant(novel.createdAt) ?? "",
    updatedAt: instant(novel.updatedAt) ?? "",
  };
}

export async function handleCatalogNovelList(
  principal: Principal,
  args: CatalogNovelListArgs,
  deps: CatalogToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return withCatalogScope(principal, deps, async owner => {
    const raw = row(
      await deps.listNovels({
        ...(args.search !== undefined ? { search: args.search } : {}),
        ...(args.publicationStatus !== undefined ? { publication: args.publicationStatus } : {}),
        ...(args.storyStatus !== undefined ? { story: args.storyStatus } : {}),
        page: args.page ?? 1,
        pageSize: args.pageSize ?? PLUGIN_CATALOG_PAGE_DEFAULT_SIZE,
        ...(owner.ownerUserId !== undefined ? { ownerUserId: owner.ownerUserId } : {}),
      })
    );
    const novels = rows(raw.novels).map(projectNovelSummary);
    const page = Number(raw.page);
    const pageSize = Number(raw.pageSize);
    return {
      novels,
      total: Number(raw.total ?? 0),
      page,
      pageSize,
      totalPages: Number(raw.totalPages ?? 0),
      /** "all": every novel (admin). "owned": only the caller's own novels (author). */
      visibleScope: owner.visibleScope,
    };
  });
}

export async function handleCatalogNovelGet(
  principal: Principal,
  args: CatalogNovelGetArgs,
  deps: CatalogToolDeps
): Promise<EditorialToolStatus<PluginCatalogNovelDetail>> {
  return withCatalogNovel(principal, args.novelId, deps, async () => {
    const loaded = await deps.getNovel(args.novelId);
    if (loaded === undefined || loaded === null) throw notFound();
    const novel = row(loaded);
    if (Number(novel.id) !== args.novelId) throw notFound();
    const [categoriesRaw, statsRaw] = await Promise.all([
      deps.getNovelCategories(args.novelId),
      deps.getNovelStats(args.novelId),
    ]);
    const stats = row(statsRaw);
    const episodeStats: PluginCatalogEpisodeStats = {
      episodeCount: Number(stats.episodeCount ?? 0),
      packageCount: Number(stats.packageCount ?? 0),
      chapterCount: Number(stats.chapterCount ?? 0),
      publishedCount: Number(stats.publishedCount ?? 0),
      draftCount: Number(stats.draftCount ?? 0),
    };
    return {
      novelId: args.novelId,
      title: String(novel.title ?? ""),
      author: nullableText(novel.author),
      slug: String(novel.slug ?? ""),
      description: nullableText(novel.description),
      publicationStatus: novel.publicationStatus === "archived" ? "archived" : "published",
      storyStatus: novel.storyStatus === "finished" ? "finished" : "ongoing",
      categories: rows(categoriesRaw)
        .map(entry => row(entry.category))
        .filter(category => Number(category.id) > 0)
        .map(category => ({
          categoryId: Number(category.id),
          name: String(category.name ?? ""),
          slug: String(category.slug ?? ""),
        })),
      stats: episodeStats,
      createdAt: instant(novel.createdAt) ?? "",
      updatedAt: instant(novel.updatedAt) ?? "",
      // IPE-PLUGIN-002C: the hash of the whole row as read, for catalog.novel.update_draft's expectedRevision.
      // R1: and of the categories - they are part of what that write can change.
      revision: catalogNovelRevision(
        novel,
        rows(categoriesRaw).map(entry => Number(row(entry.category).id))
      ),
    };
  });
}

export async function handleCatalogCategoryList(
  principal: Principal,
  args: CatalogCategoryListArgs,
  deps: CatalogToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return withCatalogScope(principal, deps, async () => {
    const raw = row(
      await deps.listCategories({
        page: args.page ?? 1,
        pageSize: args.pageSize ?? PLUGIN_CATALOG_PAGE_DEFAULT_SIZE,
      })
    );
    const categories: PluginCatalogCategorySummary[] = rows(raw.categories).map(category => ({
      categoryId: Number(category.id),
      name: String(category.name ?? ""),
      slug: String(category.slug ?? ""),
    }));
    return {
      categories,
      total: Number(raw.total ?? 0),
      page: Number(raw.page),
      pageSize: Number(raw.pageSize),
      totalPages: Number(raw.totalPages ?? 0),
    };
  });
}

// ---------------------------------------------------------------------------
// catalog.episode.list / catalog.episode.get
// ---------------------------------------------------------------------------

/**
 * The episode fields a list row and a detail answer share. `saleMode` is
 * passed in already resolved the way the reader resolves it (catalogSaleMode):
 * a list row knows only whether a legacy file exists, a full row knows more.
 */
const EPISODE_LIST_FIELDS = (episode: Record<string, unknown>, saleMode: "chapter" | "package") => ({
  episodeId: Number(episode.id),
  novelId: Number(episode.novelId),
  episodeNumber: String(episode.episodeNumber ?? ""),
  title: String(episode.title ?? ""),
  saleMode,
  isPublished: flag(episode.isPublished),
  isFree: flag(episode.isFree),
  price: String(episode.price ?? "0.00"),
  publishedAt: instant(episode.publishedAt),
  sortOrder: nullableNumber(episode.sortOrder),
  wordCount: nullableNumber(episode.wordCount),
  createdAt: instant(episode.createdAt) ?? "",
  updatedAt: instant(episode.updatedAt) ?? "",
});

export async function handleCatalogEpisodeList(
  principal: Principal,
  args: CatalogEpisodeListArgs,
  deps: CatalogToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return withCatalogNovel(principal, args.novelId, deps, async owner => {
    const raw = row(
      await deps.listEpisodes({
        novelId: args.novelId,
        ...(args.search !== undefined ? { search: args.search } : {}),
        ...(args.isPublished !== undefined ? { isPublished: args.isPublished } : {}),
        ...(args.saleMode !== undefined ? { saleMode: args.saleMode } : {}),
        page: args.page ?? 1,
        pageSize: args.pageSize ?? PLUGIN_CATALOG_PAGE_DEFAULT_SIZE,
        ...(owner.ownerUserId !== undefined ? { ownerUserId: owner.ownerUserId } : {}),
      })
    );
    const episodes: PluginCatalogEpisodeSummary[] = rows(raw.episodes).map(value => {
      const episode = row(value);
      return {
        ...EPISODE_LIST_FIELDS(episode, catalogSaleMode(episode)),
        content: {
          hasContent: flag(episode.hasContent),
          contentBytes: Number(episode.contentLength ?? 0),
          hasLegacyFile: flag(episode.hasLegacyFile),
        },
      };
    });
    return {
      novelId: args.novelId,
      episodes,
      total: Number(raw.total ?? 0),
      page: Number(raw.page),
      pageSize: Number(raw.pageSize),
      totalPages: Number(raw.totalPages ?? 0),
    };
  });
}

export async function handleCatalogEpisodeGet(
  principal: Principal,
  args: CatalogEpisodeGetArgs,
  deps: CatalogToolDeps
): Promise<EditorialToolStatus<PluginCatalogEpisodeDetail>> {
  return withCatalogNovel(principal, args.novelId, deps, async () => {
    const episode = row(await deps.getEpisode(args.episodeId));
    if (Number(episode.novelId) !== args.novelId) throw notFound();
    const flags = computeContentFlags(episode);
    return {
      ...EPISODE_LIST_FIELDS(
        episode,
        catalogSaleMode({ saleMode: episode.saleMode, hasLegacyFile: flags.hasLegacyFile, episodeNumber: episode.episodeNumber })
      ),
      description: nullableText(episode.description),
      contentFormat: nullableText(episode.contentFormat),
      content: {
        hasContent: flags.hasContent,
        contentChars: typeof episode.content === "string" ? episode.content.length : 0,
        hasLegacyFile: flags.hasLegacyFile,
      },
      editorRevision: episodeEditorRevision(episode),
    };
  });
}

// ---------------------------------------------------------------------------
// catalog.episode.read
// ---------------------------------------------------------------------------

/**
 * One page of an episode's text. The lineage (novelId, episodeId) and the
 * caller's access to the novel are proven before a single field is used; then
 * the cursor is checked against the episode revision it was issued for and
 * against the caller, and the page is cut from the text of THAT revision.
 */
export async function handleCatalogEpisodeRead(
  principal: Principal,
  args: CatalogEpisodeReadArgs,
  deps: CatalogToolDeps
): Promise<EditorialToolStatus<PluginCatalogEpisodePage>> {
  return withCatalogNovel(principal, args.novelId, deps, async () => {
    const episode = row(await deps.getEpisode(args.episodeId));
    if (Number(episode.novelId) !== args.novelId) throw notFound();
    const revision = episodeEditorRevision(episode);
    const revisionTag = revision.slice(0, 16);
    const text = typeof episode.content === "string" ? episode.content : "";
    const principalTag = catalogPrincipalTag(principal, args.episodeId);
    let offset = 0;
    if (args.cursor !== undefined) {
      const cursor = decodeEpisodeReadCursor(args.cursor);
      // Another episode, another connection, or not a cursor this server
      // issued: the same fixed answer, so nothing about either is revealed.
      if (!cursor || cursor.e !== args.episodeId || cursor.p !== principalTag) {
        throw invalid(EPISODE_CURSOR_INVALID);
      }
      // The episode changed since the cursor was issued: its remaining pages
      // would come from a different text than the ones already read.
      if (cursor.r !== revisionTag) throw conflict("EPISODE_CONFLICT");
      // Same revision, so the text is the one the cursor was cut from: a
      // position past its end, or inside a character, was not issued by a page.
      if (cursor.o > text.length || !isCharacterBoundary(text, cursor.o)) {
        throw invalid(EPISODE_CURSOR_INVALID);
      }
      offset = cursor.o;
    }
    const maxChars = args.maxChars ?? PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS;
    const page = cutEpisodeText(text, offset, maxChars);
    return {
      novelId: args.novelId,
      episodeId: args.episodeId,
      editorRevision: revision,
      contentFormat: nullableText(episode.contentFormat),
      content: page.text,
      offset,
      returned: page.text.length,
      totalChars: text.length,
      maxChars,
      nextCursor: page.hasMore
        ? encodeEpisodeReadCursor({ v: 1, e: args.episodeId, o: page.end, r: revisionTag, p: principalTag })
        : null,
      hasMore: page.hasMore,
    };
  });
}

// ---------------------------------------------------------------------------
// catalog.episode.scan
// ---------------------------------------------------------------------------

export async function handleCatalogEpisodeScan(
  principal: Principal,
  args: CatalogEpisodeScanArgs,
  deps: CatalogToolDeps
): Promise<EditorialToolStatus<PluginCatalogScanResult>> {
  return withCatalogNovel(principal, args.novelId, deps, async () => {
    // One more row than the cap tells that the novel is larger than one scan
    // reads - the scan then says so instead of reporting a partial check as
    // complete. Text and file references are never selected.
    const loadedRows = rows(await deps.listNumberingRows(args.novelId, PLUGIN_CATALOG_SCAN_MAX_EPISODES + 1));
    const episodeLimitReached = loadedRows.length > PLUGIN_CATALOG_SCAN_MAX_EPISODES;
    const scanned: CatalogNumberingRow[] = loadedRows.slice(0, PLUGIN_CATALOG_SCAN_MAX_EPISODES).map(value => ({
      id: Number(value.id),
      episodeNumber: String(value.episodeNumber ?? ""),
      saleMode: value.saleMode === "package" ? "package" : value.saleMode === "chapter" ? "chapter" : null,
      hasLegacyFile: flag(value.hasLegacyFile),
      isPublished: flag(value.isPublished),
    }));
    const hasPackages = scanned.some(value => catalogSaleMode(value) === "package");
    // The package mappings matter only where there are packages to map to.
    const [mappingValues, statsValue] = await Promise.all([
      hasPackages
        ? deps.listPackageMappings(args.novelId, PLUGIN_CATALOG_SCAN_MAX_MAPPINGS + 1)
        : Promise.resolve([]),
      deps.getNovelStats(args.novelId),
    ]);
    const loadedMappings = rows(mappingValues);
    const mappingLimitReached = loadedMappings.length > PLUGIN_CATALOG_SCAN_MAX_MAPPINGS;
    // Every mapping row stays what it is - a chapter id AND the package id it
    // is mapped to - so the analysis can ask, per package, whether THAT
    // package opens the chapter (the reader's own rule).
    const mappings: CatalogChapterMapping[] = [];
    for (const value of loadedMappings.slice(0, PLUGIN_CATALOG_SCAN_MAX_MAPPINGS)) {
      const chapterEpisodeId = Number(value.chapterEpisodeId);
      const packageEpisodeId = Number(value.packageEpisodeId);
      if (Number.isSafeInteger(chapterEpisodeId) && Number.isSafeInteger(packageEpisodeId)) {
        mappings.push({ chapterEpisodeId, packageEpisodeId });
      }
    }
    // A cap that was reached is passed down: the check it stopped is reported
    // "partial" and makes no finding the rows it did not read could disprove.
    const analysis = analyzeCatalogEpisodes({
      rows: scanned,
      mappings,
      limits: {
        maxOverlapPairs: PLUGIN_CATALOG_SCAN_MAX_OVERLAP_PAIRS,
        episodesTruncated: episodeLimitReached,
        mappingsTruncated: mappingLimitReached,
      },
    });
    const findingCounts = emptyFindingCounts();
    for (const finding of analysis.findings) findingCounts[finding.kind] += 1;

    let offset = 0;
    // The page tag is computed over the whole list, so it is known before the
    // cursor is judged.
    let page = cutCatalogFindings(analysis.findings, 0);
    if (args.cursor !== undefined) {
      const cursor = decodeCatalogScanCursor(args.cursor);
      if (!cursor || cursor.n !== args.novelId) throw invalid(SCAN_CURSOR_INVALID);
      if (cursor.t !== page.tag) throw conflict("SCAN_CONFLICT");
      if (cursor.o >= analysis.findings.length) throw invalid(SCAN_CURSOR_INVALID);
      offset = cursor.o;
      page = cutCatalogFindings(analysis.findings, offset);
    }
    const checks = analysis.checks;
    const status = checks.some(check => check.status === "partial")
      ? "incomplete"
      : page.nextOffset !== null
        ? "partial"
        : "complete";
    const stats = row(statsValue);
    return {
      novelId: args.novelId,
      counts: {
        episodes: Number(stats.episodeCount ?? 0),
        published: Number(stats.publishedCount ?? 0),
        drafts: Number(stats.draftCount ?? 0),
        packages: Number(stats.packageCount ?? 0),
        chapters: Number(stats.chapterCount ?? 0),
        mappedChapters: analysis.counts.mappedChapters,
      },
      findingCounts,
      findings: page.findings,
      findingsFrom: offset,
      findingsTruncated: page.truncated,
      coverage: {
        status,
        checks,
        scannedEpisodes: scanned.length,
        nextCursor:
          page.nextOffset !== null
            ? encodeCatalogScanCursor({ v: 1, n: args.novelId, o: page.nextOffset, t: page.tag })
            : null,
      },
    };
  });
}
