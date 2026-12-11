import { createHash } from "node:crypto";
import { z } from "zod";
// IPE-PLUGIN-002B reuses the catalog's own parsers instead of copying them:
// resolveSaleMode is the single definition of chapter vs package (legacy
// fallback included) and parseSplitRange the single definition of a package's
// chapter range.
import { resolveSaleMode } from "../../services/readerService";
import { parseSplitRange } from "../../services/packageChapterSplit.domain";
import type {
  PluginCatalogEpisodePage,
  PluginCatalogScanCheckName,
  PluginCatalogScanFinding,
  PluginCatalogScanFindingKind,
} from "../contracts";
import { intelligenceJsonSchema } from "./intelligence";

// IPE-PLUGIN-002B: the strict tool arguments of the Website Catalog & Episode
// Read tools, the opaque cursors and the pure page / scan logic. Nothing here
// reads a database: the handlers (catalogHandlers.ts) prove access first and
// then hand rows to these functions. As with the 001E tools the JSON Schema
// advertised in tools/list is DERIVED from the zod arguments.

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** List pages: default 50 rows, at most 100. */
export const PLUGIN_CATALOG_PAGE_DEFAULT_SIZE = 50;
export const PLUGIN_CATALOG_PAGE_MAX_SIZE = 100;
/** Offset pages this deep are refused instead of scanned. */
export const PLUGIN_CATALOG_PAGE_MAX_NUMBER = 100_000;
export const PLUGIN_CATALOG_SEARCH_MAX_CHARS = 200;

/** Episode text pages, in UTF-16 code units. */
export const PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS = 12_000;
export const PLUGIN_CATALOG_CONTENT_MIN_CHARS = 1_000;
export const PLUGIN_CATALOG_CONTENT_MAX_CHARS = 40_000;

/**
 * The extra ceiling over every serialized catalog answer (the structured
 * result, before the transport repeats it as text). The per-tool limits keep
 * an answer far below it - a text page is at most 40,000 code units, i.e. at
 * most 120 KB of UTF-8 - so a handler that ever exceeds it is answering with
 * something it was not sized for, and the call fails instead of shipping it.
 */
export const PLUGIN_CATALOG_RESPONSE_MAX_BYTES = 512 * 1024;

/** One scan answer holds one page of findings; the rest follow by cursor. */
export const PLUGIN_CATALOG_SCAN_FINDINGS_MAX = 100;
/**
 * A scan reads a novel's episode METADATA (never text) into memory, so it has
 * hard caps. A cap that is reached makes the scan "incomplete" - it is never
 * reported as complete.
 */
export const PLUGIN_CATALOG_SCAN_MAX_EPISODES = 10_000;
export const PLUGIN_CATALOG_SCAN_MAX_MAPPINGS = 20_000;
export const PLUGIN_CATALOG_SCAN_MAX_OVERLAP_PAIRS = 2_000;
/** Episode ids / numbers listed inside ONE finding (the message still counts them all). */
export const PLUGIN_CATALOG_SCAN_LISTED = 50;

// ---------------------------------------------------------------------------
// Argument schemas
// ---------------------------------------------------------------------------

const positiveInt = z.number().int().positive();
const opaqueCursor = z.string().min(1).max(2048).describe("nextCursor returned by the previous page.");
const page = positiveInt
  .max(PLUGIN_CATALOG_PAGE_MAX_NUMBER)
  .optional()
  .describe("1-based page number (default 1). Pages are ordered, so follow them in order.");
const pageSize = z
  .number()
  .int()
  .min(1)
  .max(PLUGIN_CATALOG_PAGE_MAX_SIZE)
  .optional()
  .describe(`Rows per page (default ${PLUGIN_CATALOG_PAGE_DEFAULT_SIZE}, at most ${PLUGIN_CATALOG_PAGE_MAX_SIZE}).`);
const novelId = positiveInt.describe("novelId from catalog.novel.list / catalog.novel.get.");

export const CatalogNovelListArgsSchema = z
  .object({
    search: z
      .string()
      .trim()
      .max(PLUGIN_CATALOG_SEARCH_MAX_CHARS)
      .optional()
      .describe("Keep novels whose title or author name contains this text."),
    publicationStatus: z.enum(["published", "archived"]).optional(),
    storyStatus: z.enum(["ongoing", "finished"]).optional(),
    page,
    pageSize,
  })
  .strict();
export type CatalogNovelListArgs = z.infer<typeof CatalogNovelListArgsSchema>;

export const CatalogNovelGetArgsSchema = z.object({ novelId }).strict();
export type CatalogNovelGetArgs = z.infer<typeof CatalogNovelGetArgsSchema>;

export const CatalogCategoryListArgsSchema = z.object({ page, pageSize }).strict();
export type CatalogCategoryListArgs = z.infer<typeof CatalogCategoryListArgsSchema>;

export const CatalogEpisodeListArgsSchema = z
  .object({
    novelId,
    search: z
      .string()
      .trim()
      .max(PLUGIN_CATALOG_SEARCH_MAX_CHARS)
      .optional()
      .describe("Keep episodes whose title or episode number contains this text."),
    isPublished: z.boolean().optional().describe("true: published only. false: drafts only. Omit: both."),
    // The filter is the stored column, which the schema keeps NOT NULL for
    // every row an episode list can return.
    saleMode: z.enum(["chapter", "package"]).optional().describe("Keep episodes by their sale mode (chapter or package)."),
    page,
    pageSize,
  })
  .strict();
export type CatalogEpisodeListArgs = z.infer<typeof CatalogEpisodeListArgsSchema>;

export const CatalogEpisodeGetArgsSchema = z
  .object({
    novelId,
    episodeId: positiveInt.describe("episodeId from catalog.episode.list. It must belong to novelId."),
  })
  .strict();
export type CatalogEpisodeGetArgs = z.infer<typeof CatalogEpisodeGetArgsSchema>;

export const CatalogEpisodeReadArgsSchema = z
  .object({
    novelId,
    episodeId: positiveInt.describe("episodeId from catalog.episode.list / catalog.episode.get."),
    cursor: opaqueCursor.optional(),
    maxChars: z
      .number()
      .int()
      .min(PLUGIN_CATALOG_CONTENT_MIN_CHARS)
      .max(PLUGIN_CATALOG_CONTENT_MAX_CHARS)
      .optional()
      .describe(`Text per page in UTF-16 code units (default ${PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS}, at most ${PLUGIN_CATALOG_CONTENT_MAX_CHARS}).`),
  })
  .strict();
export type CatalogEpisodeReadArgs = z.infer<typeof CatalogEpisodeReadArgsSchema>;

export const CatalogEpisodeScanArgsSchema = z
  .object({
    novelId,
    cursor: opaqueCursor.optional().describe("coverage.nextCursor of a scan with more findings than one answer holds."),
  })
  .strict();
export type CatalogEpisodeScanArgs = z.infer<typeof CatalogEpisodeScanArgsSchema>;

/** Every 002B tool with its argument schema, keyed by capability. */
export const CATALOG_TOOL_SCHEMAS = {
  "catalog.novel.list": CatalogNovelListArgsSchema,
  "catalog.novel.get": CatalogNovelGetArgsSchema,
  "catalog.category.list": CatalogCategoryListArgsSchema,
  "catalog.episode.list": CatalogEpisodeListArgsSchema,
  "catalog.episode.get": CatalogEpisodeGetArgsSchema,
  "catalog.episode.read": CatalogEpisodeReadArgsSchema,
  "catalog.episode.scan": CatalogEpisodeScanArgsSchema,
} as const satisfies Record<string, z.ZodType>;

export type CatalogCapability = keyof typeof CATALOG_TOOL_SCHEMAS;

/** tools/list inputSchema of the 002B tools - the same derivation as the 001E tools. */
export const CATALOG_TOOL_JSON_SCHEMAS = Object.fromEntries(
  Object.entries(CATALOG_TOOL_SCHEMAS).map(([capability, schema]) => [
    capability,
    intelligenceJsonSchema(schema),
  ])
) as Record<CatalogCapability, Record<string, unknown>>;

// ---------------------------------------------------------------------------
// cursors
// ---------------------------------------------------------------------------

/**
 * The opaque episode-text cursor: the episode, the position the next page
 * starts at (`o`), the episode revision the pages were cut from (`r`) and the
 * caller (`p`). A page is only ever continued for the episode revision it was
 * issued for - an edited episode makes the rest of the cursor stale - and
 * only by the connection it was issued to.
 */
const EpisodeReadCursorSchema = z
  .object({
    v: z.literal(1),
    e: z.number().int().positive(),
    o: z.number().int().nonnegative(),
    r: z.string().regex(/^[0-9a-f]{16}$/),
    p: z.string().regex(/^[0-9a-f]{16}$/),
  })
  .strict();
export type EpisodeReadCursor = z.infer<typeof EpisodeReadCursorSchema>;

/**
 * The opaque scan cursor: the novel and where the next page of findings
 * starts (`o`), with the list it was cut from (`t`) - the scan runs again for
 * every page and refuses a page for a list it no longer produces.
 */
const CatalogScanCursorSchema = z
  .object({
    v: z.literal(1),
    n: z.number().int().positive(),
    o: z.number().int().positive(),
    t: z.string().regex(/^[0-9a-f]{16}$/),
  })
  .strict();
export type CatalogScanCursor = z.infer<typeof CatalogScanCursorSchema>;

function decodeCursor<T>(schema: z.ZodType<T>, value: string): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function encodeCursor(cursor: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

/** null when the string is not a cursor this server issued. */
export function decodeEpisodeReadCursor(value: string): EpisodeReadCursor | null {
  return decodeCursor(EpisodeReadCursorSchema, value);
}

export function encodeEpisodeReadCursor(cursor: EpisodeReadCursor): string {
  return encodeCursor(cursor);
}

/**
 * What ties an episode-text cursor to its caller: a digest of the bound user
 * and OAuth client (never the token, which rotates). Cursors are not signed -
 * like every other plugin cursor this is a plain encoding - so each page
 * re-proves access and the episode revision from the database; the digest
 * only stops one connection from continuing another one's cursor.
 */
export function catalogPrincipalTag(
  principal: { userId: number; clientId: string },
  episodeId: number
): string {
  return digest(`plugin-catalog-episode-read|${principal.userId}|${principal.clientId}|${episodeId}`);
}

/** null when the string is not a cursor this server issued. */
export function decodeCatalogScanCursor(value: string): CatalogScanCursor | null {
  return decodeCursor(CatalogScanCursorSchema, value);
}

export function encodeCatalogScanCursor(cursor: CatalogScanCursor): string {
  return encodeCursor(cursor);
}

// ---------------------------------------------------------------------------
// catalog.episode.read - page cutting (pure)
// ---------------------------------------------------------------------------

/** A character the next page must not begin with: a combining mark, a modifier (skin tones), a joiner. (Constructed, like novelSearchRanking's pattern, because the project type-checks at an ES5 target.) */
const NEXT_PAGE_HEAD = new RegExp("^[\\p{M}\\p{Sk}\\u200c\\u200d]", "u");
/** ... and must not be cut away from: a joiner stays with the character after it. */
const JOINER_BEFORE_CUT = new RegExp("^[\\u200c\\u200d]", "u");

/** True where index `end` would split a character that takes two code units. */
function splitsSurrogatePair(text: string, end: number): boolean {
  const last = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  return last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

/** True where cutting the text at `end` would leave a broken character on either side. */
function cutsInsideCharacter(text: string, offset: number, end: number): boolean {
  if (end >= text.length || end <= offset) return false;
  return (
    splitsSurrogatePair(text, end) ||
    NEXT_PAGE_HEAD.test(text.slice(end, end + 2)) ||
    JOINER_BEFORE_CUT.test(text.slice(end - 1, end))
  );
}

/**
 * Cuts one page out of an episode's text. A page holds about `maxChars` UTF-16
 * code units and never ends inside a character: not between the two halves of
 * a surrogate pair, not before a combining mark or modifier (Thai vowels and
 * tone marks, emoji skin tones, ZWJ sequences) and not right after a joiner -
 * the next page starts at a whole character. The end is moved back to the
 * character's start, or - when the character itself does not fit in what is
 * left of the page - forward past it, so a page is never a broken half and
 * following nextCursor always moves on.
 */
export function cutEpisodeText(
  content: string,
  offset: number,
  maxChars: number
): { text: string; end: number; hasMore: boolean } {
  let end = Math.min(offset + maxChars, content.length);
  // Back off to the start of the character the cut falls inside.
  for (let guard = 0; guard < 32 && end > offset + 1 && cutsInsideCharacter(content, offset, end); guard += 1) {
    end -= 1;
  }
  // The character does not fit in what is left of the page: finish it here.
  for (let guard = 0; guard < 32 && cutsInsideCharacter(content, offset, end); guard += 1) {
    end += 1;
  }
  return { text: content.slice(offset, end), end, hasMore: end < content.length };
}

/**
 * Whether `offset` is a place a page may start: not the second half of a
 * surrogate pair and not a combining mark or joiner. cutEpisodeText only ever
 * ends a page at such a place, so a cursor that points anywhere else was not
 * issued by a page.
 */
export function isCharacterBoundary(text: string, offset: number): boolean {
  if (offset < 0 || offset > text.length) return false;
  if (offset === text.length) return true;
  const unit = text.charCodeAt(offset);
  return !(unit >= 0xdc00 && unit <= 0xdfff) && !NEXT_PAGE_HEAD.test(text.slice(offset, offset + 2));
}

/** The serialized size of a catalog answer, in bytes. */
export function catalogAnswerBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

// ---------------------------------------------------------------------------
// catalog.episode.scan - numbering analysis (pure)
// ---------------------------------------------------------------------------

/** The episode metadata a scan reads: no text, and only whether a legacy file exists. */
export type CatalogNumberingRow = {
  id: number;
  episodeNumber: string;
  saleMode: "chapter" | "package" | null;
  isPublished: boolean;
  hasLegacyFile: boolean;
};

export type CatalogScanCheckStatus = {
  name: PluginCatalogScanCheckName;
  status: "ran" | "partial";
  reason: string | null;
};

export type CatalogEpisodeAnalysis = {
  /** Every finding of the novel, in the order the answers page them. */
  findings: PluginCatalogScanFinding[];
  checks: CatalogScanCheckStatus[];
  counts: {
    published: number;
    drafts: number;
    packages: number;
    chapters: number;
    /** Chapter episodes a package of this novel opens through a mapping row - the intended package mapping. */
    mappedChapters: number;
  };
};

export type CatalogNumberingLimits = {
  maxOverlapPairs: number;
  /**
   * The rows are only the first part of the novel's episodes (a size limit
   * stopped the read). A finding the unread rows could disprove is then not
   * made: a chapter that seems missing between two read ones may simply be
   * among the rows not read, so no missing range is reported.
   */
  episodesTruncated: boolean;
  /**
   * The mapping rows are only the first part of the novel's. A chapter that
   * looks unmapped may be mapped by a row not read, so no unmapped chapter is
   * reported and mappedChapters counts the mappings that were read only.
   */
  mappingsTruncated: boolean;
};

const NUMERIC_EPISODE_NUMBER = /^[0-9]{1,14}([.][0-9]{1,6})?$/;
const SEVERITY_RANK = { error: 0, warning: 1, info: 2 } as const;
const FINDING_KINDS: readonly PluginCatalogScanFindingKind[] = [
  "duplicate_number",
  "package_overlap",
  "missing_range",
  "chapter_in_package_unmapped",
  "package_without_range",
  "non_numeric_number",
];

/** "005", "5" and "5.0" are one number: the key the duplicate check groups by; null when the value is not numeric. */
export function catalogNumberKey(value: string): string | null {
  const trimmed = value.trim();
  if (!NUMERIC_EPISODE_NUMBER.test(trimmed)) return null;
  const [whole, fraction = ""] = trimmed.split(".");
  return `${whole.replace(/^0+(?=[0-9])/, "")}.${fraction.replace(/0+$/, "")}`;
}

function chapterSpan(start: number, end: number): string {
  return start === end ? `chapter ${start}` : `chapters ${start} - ${end}`;
}

/** The first index of `values` (ascending) that is not below `target`. */
function firstAtLeast(values: readonly number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The first episode id of a finding, for a stable order. */
function firstEpisodeId(finding: PluginCatalogScanFinding): number {
  return finding.episodeIds.length > 0 ? Math.min(...finding.episodeIds) : Number.MAX_SAFE_INTEGER;
}

/** Errors before warnings before infos, then by kind, then by the first episode they name. */
export function orderCatalogFindings(findings: readonly PluginCatalogScanFinding[]): PluginCatalogScanFinding[] {
  return findings
    .map((finding, index) => ({ finding, index }))
    .sort(
      (left, right) =>
        SEVERITY_RANK[left.finding.severity] - SEVERITY_RANK[right.finding.severity] ||
        FINDING_KINDS.indexOf(left.finding.kind) - FINDING_KINDS.indexOf(right.finding.kind) ||
        firstEpisodeId(left.finding) - firstEpisodeId(right.finding) ||
        left.index - right.index
    )
    .map(entry => entry.finding);
}

/** What makes a finding the finding it is - the scan's page tag is a digest of these, in order. */
function catalogFindingKey(finding: PluginCatalogScanFinding): string {
  const range = finding.range ? `${finding.range.start}-${finding.range.end}` : "";
  return [finding.kind, finding.severity, finding.episodeIds.join(","), finding.episodeNumbers.join(","), range, finding.message].join("\u001f");
}

/**
 * One page of the ordered findings: where the page starts, the rest, and the
 * tag of the whole list it was cut from.
 */
export function cutCatalogFindings(
  ordered: readonly PluginCatalogScanFinding[],
  offset: number
): { findings: PluginCatalogScanFinding[]; nextOffset: number | null; truncated: boolean; tag: string } {
  const page = ordered.slice(offset, offset + PLUGIN_CATALOG_SCAN_FINDINGS_MAX);
  const nextOffset = offset + page.length < ordered.length ? offset + page.length : null;
  return {
    findings: page,
    nextOffset,
    truncated: nextOffset !== null,
    tag: createHash("sha256")
      .update(ordered.map(catalogFindingKey).join("\n"), "utf8")
      .digest("hex")
      .slice(0, 16),
  };
}

/**
 * One packageChapterMappings row the way the reader reads it: a chapter
 * episode id and the package episode id it is mapped to. The reader never
 * looks at how the row was derived, so neither does the scan.
 */
export type CatalogChapterMapping = { chapterEpisodeId: number; packageEpisodeId: number };

/**
 * The sale mode of an episode row that carries only WHETHER a legacy file
 * exists (list pages and the scan never load the file reference): the
 * reader's own resolveSaleMode() over the same three inputs - the stored
 * mode first, then a legacy file, then a range-style number. Every place the
 * catalog tools classify an episode goes through here, so one episode is
 * never a chapter in a list and a package in a scan.
 */
export function catalogSaleMode(row: { saleMode?: unknown; hasLegacyFile?: unknown; episodeNumber?: unknown }): "chapter" | "package" {
  return resolveSaleMode({
    saleMode: row.saleMode === "chapter" || row.saleMode === "package" ? row.saleMode : null,
    fileUrl: row.hasLegacyFile === true || row.hasLegacyFile === 1 || row.hasLegacyFile === "1" ? "legacy-file" : null,
    episodeNumber: row.episodeNumber,
  });
}

/** What a check says when the episode rows were cut short at the scan's cap. */
const EPISODES_TRUNCATED =
  `the novel has more episodes than one scan reads (${PLUGIN_CATALOG_SCAN_MAX_EPISODES}); ` +
  `only the first ${PLUGIN_CATALOG_SCAN_MAX_EPISODES} episodes were checked`;
/** ... and when the mapping rows were. */
const MAPPINGS_TRUNCATED =
  `the novel has more package mappings than one scan reads (${PLUGIN_CATALOG_SCAN_MAX_MAPPINGS}); ` +
  "a chapter that looks unmapped may be mapped by a row that was not read, so no unmapped chapter is reported " +
  "and mappedChapters counts only the mappings that were read";

/** "ran", or "partial" with the reason a size limit stopped it. */
function coverageCheck(name: PluginCatalogScanCheckName, stoppedBy: string | null): CatalogScanCheckStatus {
  return stoppedBy === null ? { name, status: "ran", reason: null } : { name, status: "partial", reason: stoppedBy };
}

/**
 * The numbering analysis of one novel's episodes - metadata only.
 *
 *  - duplicate_number: one chapter number held by more than one chapter
 *    ("005" and "5" are the same number).
 *  - package_overlap: two packages whose ranges share chapters.
 *  - missing_range: chapters, from 1 to the last one covered, that no
 *    PUBLISHED chapter covers and no PUBLISHED package range includes.
 *  - chapter_in_package_unmapped: a chapter inside a package range that
 *    THIS package does not open - there is no mapping row of that exact
 *    pair, which is the only thing the reader honors (the chapter is mapped
 *    to no package, or to another package only). A chapter the package does
 *    open is the intended package mapping (a package split into, or matched
 *    with, its chapters) and is never a finding - it is counted in
 *    mappedChapters instead.
 *  - package_without_range / non_numeric_number: rows the numbering cannot
 *    place, reported so nothing is silently skipped.
 *
 * Never throws and never reads text. Rows are expected in id order, so the
 * result is deterministic for the same rows.
 */
export function analyzeCatalogEpisodes(input: {
  rows: readonly CatalogNumberingRow[];
  mappings: readonly CatalogChapterMapping[];
  limits: CatalogNumberingLimits;
}): CatalogEpisodeAnalysis {
  const { rows } = input;
  const findings: PluginCatalogScanFinding[] = [];
  const counts = { published: 0, drafts: 0, packages: 0, chapters: 0, mappedChapters: 0 };

  type ChapterRow = { id: number; number: string; value: number; isPublished: boolean };
  type PackageRow = { id: number; number: string; range: { start: number; end: number } | null; isPublished: boolean };
  const chapters: ChapterRow[] = [];
  const packages: PackageRow[] = [];

  for (const row of rows) {
    if (row.isPublished) counts.published += 1;
    else counts.drafts += 1;
    if (catalogSaleMode(row) === "package") {
      const range = parseSplitRange(row.episodeNumber);
      packages.push({ id: row.id, number: row.episodeNumber, range, isPublished: row.isPublished });
      continue;
    }
    counts.chapters += 1;
    const key = catalogNumberKey(row.episodeNumber);
    if (key === null) {
      findings.push({
        kind: "non_numeric_number",
        severity: "info",
        message: `Episode number "${row.episodeNumber}" is not a number, so it takes no place in the chapter sequence.`,
        episodeIds: [row.id],
        episodeNumbers: [row.episodeNumber],
        range: null,
      });
      continue;
    }
    chapters.push({ id: row.id, number: row.episodeNumber, value: Number(row.episodeNumber.trim()), isPublished: row.isPublished });
  }
  counts.packages = packages.length;

  // One chapter number, more than one chapter.
  const byNumber = new Map<string, ChapterRow[]>();
  for (const chapter of chapters) {
    const key = catalogNumberKey(chapter.number) as string;
    const group = byNumber.get(key);
    if (group) group.push(chapter);
    else byNumber.set(key, [chapter]);
  }
  for (const key of Array.from(byNumber.keys())) {
    const group = byNumber.get(key) as ChapterRow[];
    if (group.length < 2) continue;
    findings.push({
      kind: "duplicate_number",
      severity: "error",
      message: `Chapter number ${key.endsWith(".") ? key.slice(0, -1) : key} is held by ${group.length} episodes (${group.map(chapter => chapter.number).join(", ")}).`,
      episodeIds: group.map(chapter => chapter.id).slice(0, PLUGIN_CATALOG_SCAN_LISTED),
      episodeNumbers: group.map(chapter => chapter.number).slice(0, PLUGIN_CATALOG_SCAN_LISTED),
      range: { start: group[0].value, end: group[0].value },
    });
  }

  // Packages: what each one covers, and where two of them overlap.
  const ranged = packages.filter((pkg): pkg is PackageRow & { range: { start: number; end: number } } => pkg.range !== null);
  for (const pkg of packages) {
    if (pkg.range !== null) continue;
    findings.push({
      kind: "package_without_range",
      severity: "info",
      message: `Package "${pkg.number}" has no chapter range of the form "N - M", so the scan cannot tell which chapters it covers.`,
      episodeIds: [pkg.id],
      episodeNumbers: [pkg.number],
      range: null,
    });
  }
  const sorted = ranged.slice().sort((left, right) => left.range.start - right.range.start || right.range.end - left.range.end || left.id - right.id);
  let overlapPairs = 0;
  let overlapLimitReached = false;
  for (let i = 0; i < sorted.length && !overlapLimitReached; i += 1) {
    for (let j = i + 1; j < sorted.length && sorted[j].range.start <= sorted[i].range.end; j += 1) {
      if (overlapPairs >= input.limits.maxOverlapPairs) {
        overlapLimitReached = true;
        break;
      }
      overlapPairs += 1;
      const from = Math.max(sorted[i].range.start, sorted[j].range.start);
      const to = Math.min(sorted[i].range.end, sorted[j].range.end);
      findings.push({
        kind: "package_overlap",
        severity: "error",
        message: `Package "${sorted[i].number}" overlaps package "${sorted[j].number}" on ${chapterSpan(from, to)}.`,
        episodeIds: [sorted[i].id, sorted[j].id],
        episodeNumbers: [sorted[i].number, sorted[j].number],
        range: { start: from, end: to },
      });
    }
  }

  // Does THIS package open the chapter? The reader opens a chapter through an
  // owned package only through a persisted mapping row of exactly that pair
  // (packageOwnershipService: any derivation, and never a row that maps a
  // chapter to itself), so the question is asked per package, not per
  // chapter: a chapter mapped to another package is still closed to this one.
  const chapterIds = new Set<number>(chapters.map(chapter => chapter.id));
  const packageNumber = new Map<number, string>();
  for (const pkg of packages) packageNumber.set(pkg.id, pkg.number);
  const openers = new Map<number, number[]>();
  for (const mapping of input.mappings) {
    // Lineage: both ends must be episodes of this novel as it was read - the
    // chapter a chapter, the package a package.
    if (mapping.chapterEpisodeId === mapping.packageEpisodeId) continue;
    if (!chapterIds.has(mapping.chapterEpisodeId) || !packageNumber.has(mapping.packageEpisodeId)) continue;
    const mapped = openers.get(mapping.chapterEpisodeId);
    if (mapped) mapped.push(mapping.packageEpisodeId);
    else openers.set(mapping.chapterEpisodeId, [mapping.packageEpisodeId]);
  }
  counts.mappedChapters = openers.size;
  // Withheld when the mapping rows were cut short: an unread mapping may be
  // the very pair that is missing.
  if (!input.limits.mappingsTruncated) {
    const byValue = chapters.slice().sort((left, right) => left.value - right.value || left.id - right.id);
    const values = byValue.map(chapter => chapter.value);
    for (const pkg of ranged) {
      const missed: Array<{ chapter: ChapterRow; elsewhere: number[] }> = [];
      for (let i = firstAtLeast(values, pkg.range.start); i < byValue.length && byValue[i].value <= pkg.range.end; i += 1) {
        const mapped = openers.get(byValue[i].id) ?? [];
        if (mapped.indexOf(pkg.id) !== -1) continue;
        missed.push({ chapter: byValue[i], elsewhere: mapped });
      }
      if (missed.length === 0) continue;
      const one = missed.length === 1;
      const detail = missed.slice(0, PLUGIN_CATALOG_SCAN_LISTED).map(({ chapter, elsewhere }) =>
        elsewhere.length === 0
          ? `${chapter.number} (not mapped to a package)`
          : `${chapter.number} (mapped to ${elsewhere.length === 1 ? "package" : "packages"} ${elsewhere.map(id => `"${packageNumber.get(id) ?? id}"`).join(", ")})`
      );
      const more = missed.length > PLUGIN_CATALOG_SCAN_LISTED ? ` and ${missed.length - PLUGIN_CATALOG_SCAN_LISTED} more` : "";
      findings.push({
        kind: "chapter_in_package_unmapped",
        severity: "warning",
        message: `${missed.length} ${one ? "chapter lies" : "chapters lie"} inside package "${pkg.number}" (${pkg.range.start} - ${pkg.range.end}) but the package does not open ${one ? "it" : "them"}: ${detail.join(", ")}${more}.`,
        episodeIds: [pkg.id, ...missed.map(entry => entry.chapter.id)].slice(0, PLUGIN_CATALOG_SCAN_LISTED),
        episodeNumbers: [pkg.number, ...missed.map(entry => entry.chapter.number)].slice(0, PLUGIN_CATALOG_SCAN_LISTED),
        range: { start: pkg.range.start, end: pkg.range.end },
      });
    }
  }

  // What readers can walk: published chapters and published package ranges.
  // Gaps are the whole chapters between two covered stretches, from chapter 1
  // up to the last covered one. Withheld when the episode rows were cut
  // short: a chapter that seems missing may be among the rows not read.
  if (!input.limits.episodesTruncated) {
    const covered: Array<{ start: number; end: number }> = [];
    for (const chapter of chapters) if (chapter.isPublished) covered.push({ start: chapter.value, end: chapter.value });
    for (const pkg of ranged) if (pkg.isPublished) covered.push({ start: pkg.range.start, end: pkg.range.end });
    covered.sort((left, right) => left.start - right.start || left.end - right.end);
    const merged: Array<{ start: number; end: number }> = [];
    for (const interval of covered) {
      const last = merged[merged.length - 1];
      // Two stretches are one as long as no whole chapter is missing between
      // them: the first whole chapter after `last` is floor(end) + 1, the last
      // whole chapter before `interval` is ceil(start) - 1.
      if (last && Math.floor(last.end) + 1 >= Math.ceil(interval.start)) last.end = Math.max(last.end, interval.end);
      else merged.push({ start: interval.start, end: interval.end });
    }
    const gap = (start: number, end: number) => {
      const span = chapterSpan(start, end);
      const one = start === end;
      findings.push({
        kind: "missing_range",
        severity: "warning",
        message: `${span.charAt(0).toUpperCase()}${span.slice(1)} ${one ? "is" : "are"} not published: no published chapter and no published package covers ${one ? "it" : "them"}.`,
        episodeIds: [],
        episodeNumbers: [],
        range: { start, end },
      });
    };
    if (merged.length > 0 && Math.ceil(merged[0].start) - 1 >= 1) gap(1, Math.ceil(merged[0].start) - 1);
    for (let i = 1; i < merged.length; i += 1) {
      const start = Math.floor(merged[i - 1].end) + 1;
      const end = Math.ceil(merged[i].start) - 1;
      if (start <= end) gap(start, end);
    }
  }

  // Every finding made so far is a fact of the rows that were read (a
  // duplicate, an overlap, a row that does not parse); a check stopped by a
  // size limit is only "partial", and says what it left out.
  const episodesTruncated = input.limits.episodesTruncated;
  const mappingsTruncated = input.limits.mappingsTruncated;
  return {
    findings: orderCatalogFindings(findings),
    checks: [
      coverageCheck("episode_numbers", episodesTruncated ? EPISODES_TRUNCATED : null),
      coverageCheck(
        "package_ranges",
        episodesTruncated
          ? EPISODES_TRUNCATED
          : overlapLimitReached
            ? `more than ${input.limits.maxOverlapPairs} overlapping package pairs; the pairs after that were not compared`
            : null
      ),
      coverageCheck("published_coverage", episodesTruncated ? `${EPISODES_TRUNCATED}; no missing published range is reported` : null),
      coverageCheck(
        "package_mapping",
        mappingsTruncated ? MAPPINGS_TRUNCATED : episodesTruncated ? EPISODES_TRUNCATED : null
      ),
    ],
    counts,
  };
}

/** Zeroed per-kind counts, in a fixed shape. */
export function emptyFindingCounts(): Record<PluginCatalogScanFindingKind, number> {
  const counts = {} as Record<PluginCatalogScanFindingKind, number>;
  for (const kind of FINDING_KINDS) counts[kind] = 0;
  return counts;
}
