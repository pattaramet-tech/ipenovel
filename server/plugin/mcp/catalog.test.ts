import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { PLUGIN_CAPABILITIES, PLUGIN_PERMISSION_SCOPES, PLUGIN_V1_ENABLED_CAPABILITIES } from "../controlPlane";
import { CATALOG_DRAFT_TOOL_SCHEMAS } from "./catalogDraft";
import {
  CATALOG_TOOL_JSON_SCHEMAS,
  CATALOG_TOOL_SCHEMAS,
  CatalogEpisodeListArgsSchema,
  CatalogEpisodeReadArgsSchema,
  CatalogEpisodeScanArgsSchema,
  CatalogNovelListArgsSchema,
  PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS,
  PLUGIN_CATALOG_CONTENT_MAX_CHARS,
  PLUGIN_CATALOG_PAGE_DEFAULT_SIZE,
  PLUGIN_CATALOG_PAGE_MAX_NUMBER,
  PLUGIN_CATALOG_PAGE_MAX_SIZE,
  PLUGIN_CATALOG_SCAN_FINDINGS_MAX,
  PLUGIN_CATALOG_SCAN_LISTED,
  analyzeCatalogEpisodes,
  catalogAnswerBytes,
  catalogNumberKey,
  catalogPrincipalTag,
  catalogSaleMode,
  cutCatalogFindings,
  cutEpisodeText,
  decodeCatalogScanCursor,
  decodeEpisodeReadCursor,
  encodeCatalogScanCursor,
  encodeEpisodeReadCursor,
  isCharacterBoundary,
  orderCatalogFindings,
  type CatalogChapterMapping,
  type CatalogEpisodeAnalysis,
  type CatalogNumberingLimits,
  type CatalogNumberingRow,
} from "./catalog";

// IPE-PLUGIN-002B - the pure half of the Website Catalog & Episode Read
// tools: argument schemas and what tools/list promises for them, the two
// opaque cursors, the character-safe cutting of an episode's text, and the
// numbering scan. No database: the scan is fed the metadata rows the handler
// read.

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

const TAG = "0123456789abcdef";

function chapter(number: string, isPublished = true, id?: number): CatalogNumberingRow {
  return { id: id ?? 0, episodeNumber: number, saleMode: "chapter", isPublished, hasLegacyFile: false };
}

function pack(number: string, isPublished = true, id?: number): CatalogNumberingRow {
  return { id: id ?? 0, episodeNumber: number, saleMode: "package", isPublished, hasLegacyFile: false };
}

/** Rows get distinct ids, so findings that name several of them have something to name. */
function withIds(input: CatalogNumberingRow[]): CatalogNumberingRow[] {
  let next = 1;
  return input.map(row => ({ ...row, id: row.id || next++ }));
}

/** No size limit stopped anything unless a test says so. */
const NO_LIMIT: CatalogNumberingLimits = { maxOverlapPairs: 10_000, episodesTruncated: false, mappingsTruncated: false };

/** The mappings of a fixture: real pairs, or - for a fixture with ONE package - the ids of the chapters mapped to it. */
type Mappings = readonly CatalogChapterMapping[] | ReadonlySet<number>;
const NONE: Mappings = [];

const isChapterSet = (mappings: Mappings): mappings is ReadonlySet<number> => mappings instanceof Set;

function pairsOf(input: CatalogNumberingRow[], mappings: Mappings): readonly CatalogChapterMapping[] {
  if (!isChapterSet(mappings)) return mappings;
  const pkg = withIds(input).find(row => catalogSaleMode(row) === "package");
  return Array.from(mappings).map(chapterEpisodeId => ({ chapterEpisodeId, packageEpisodeId: pkg ? pkg.id : 0 }));
}

function scan(input: CatalogNumberingRow[], mappings: Mappings = NONE, limits: Partial<CatalogNumberingLimits> = {}) {
  return analyzeCatalogEpisodes({ rows: withIds(input), mappings: pairsOf(input, mappings), limits: { ...NO_LIMIT, ...limits } });
}

function kindsOf(input: CatalogNumberingRow[], mappings: Mappings = NONE) {
  return scan(input, mappings).findings.map(finding => finding.kind);
}

// ---------------------------------------------------------------------------
// argument schemas + tools/list
// ---------------------------------------------------------------------------

describe("002B argument schemas", () => {
  it("every 002B tool has a schema, and the registry has no tool without one", () => {
    // The catalog.* tools of 002B are its seven reads; the five 002C draft writes have their own schemas.
    const catalogCapabilities = Object.keys(PLUGIN_CAPABILITIES).filter(
      name => name.startsWith("catalog.") && PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].effect === "READ_ONLY"
    );
    expect(Object.keys(CATALOG_TOOL_SCHEMAS).sort()).toEqual(catalogCapabilities.sort());
    expect(Object.keys(CATALOG_TOOL_JSON_SCHEMAS).sort()).toEqual(catalogCapabilities.sort());
    const everyCatalogTool = Object.keys(PLUGIN_CAPABILITIES).filter(name => name.startsWith("catalog."));
    expect([...Object.keys(CATALOG_TOOL_SCHEMAS), ...Object.keys(CATALOG_DRAFT_TOOL_SCHEMAS)].sort()).toEqual(
      everyCatalogTool.sort()
    );
    for (const name of catalogCapabilities) {
      expect(PLUGIN_V1_ENABLED_CAPABILITIES as readonly string[], name).toContain(name);
    }
  });

  it("takes only resource locators and filters - never an actor, an account or an owner", () => {
    const schemas: Array<[string, z.ZodTypeAny]> = [
      ["catalog.novel.list", CatalogNovelListArgsSchema],
      ["catalog.episode.list", CatalogEpisodeListArgsSchema],
      ["catalog.episode.read", CatalogEpisodeReadArgsSchema],
      ["catalog.episode.scan", CatalogEpisodeScanArgsSchema],
    ];
    for (const [name, schema] of schemas) {
      for (const key of ["actorUserId", "userId", "ownerUserId", "accessPolicy", "role", "admin", "asUserId"]) {
        const extra: Record<string, unknown> = { novelId: 1, [key]: 7 };
        expect(schema.safeParse(extra).success, `${name} ${key}`).toBe(false);
      }
    }
    // Neither a column selector nor a filter on anything but the listed fields.
    expect(CatalogEpisodeReadArgsSchema.safeParse({ novelId: 1, episodeId: 2, includeContent: "all" }).success).toBe(false);
    expect(CatalogEpisodeListArgsSchema.safeParse({ novelId: 1, columns: ["content"] }).success).toBe(false);
  });

  it("keeps list pages at default 50 and at most 100 rows, and refuses page 0 or a negative page", () => {
    expect(PLUGIN_CATALOG_PAGE_DEFAULT_SIZE).toBe(50);
    expect(PLUGIN_CATALOG_PAGE_MAX_SIZE).toBe(100);
    const valid = { novelId: 1 };
    expect(CatalogEpisodeListArgsSchema.safeParse(valid).success).toBe(true);
    expect(CatalogEpisodeListArgsSchema.safeParse({ ...valid, pageSize: 100 }).success).toBe(true);
    expect(CatalogEpisodeListArgsSchema.safeParse({ ...valid, pageSize: 101 }).success).toBe(false);
    expect(CatalogEpisodeListArgsSchema.safeParse({ ...valid, pageSize: 0 }).success).toBe(false);
    expect(CatalogEpisodeListArgsSchema.safeParse({ ...valid, pageSize: 2.5 }).success).toBe(false);
    expect(CatalogEpisodeListArgsSchema.safeParse({ ...valid, page: 0 }).success).toBe(false);
    expect(CatalogEpisodeListArgsSchema.safeParse({ ...valid, page: PLUGIN_CATALOG_PAGE_MAX_NUMBER }).success).toBe(true);
    expect(CatalogEpisodeListArgsSchema.safeParse({ ...valid, page: PLUGIN_CATALOG_PAGE_MAX_NUMBER + 1 }).success).toBe(false);
    expect(CatalogNovelListArgsSchema.safeParse({}).success).toBe(true);
    expect(CatalogNovelListArgsSchema.safeParse({ pageSize: undefined }).success).toBe(true);
  });

  it("takes only the published/archived and ongoing/finished filters, both sale modes, and a bounded search", () => {
    expect(CatalogNovelListArgsSchema.safeParse({ publicationStatus: "draft" }).success).toBe(false);
    expect(CatalogNovelListArgsSchema.safeParse({ publicationStatus: "archived" }).success).toBe(true);
    expect(CatalogNovelListArgsSchema.safeParse({ storyStatus: "hiatus" }).success).toBe(false);
    expect(CatalogNovelListArgsSchema.safeParse({ storyStatus: "finished" }).success).toBe(true);
    expect(CatalogEpisodeListArgsSchema.safeParse({ novelId: 1, saleMode: "bundle" }).success).toBe(false);
    expect(CatalogEpisodeListArgsSchema.safeParse({ novelId: 1, saleMode: "package" }).success).toBe(true);
    expect(CatalogEpisodeListArgsSchema.safeParse({ novelId: 1, isPublished: "true" }).success).toBe(false);
    expect(CatalogEpisodeListArgsSchema.safeParse({ novelId: 1, isPublished: false }).success).toBe(true);
    expect(CatalogEpisodeListArgsSchema.safeParse({ novelId: 1, search: "x".repeat(201) }).success).toBe(false);
    expect(CatalogEpisodeListArgsSchema.safeParse({ novelId: 1, search: "  บทที่ 1  " })).toMatchObject({
      success: true,
      data: { search: "บทที่ 1" },
    });
  });

  it("keeps an episode text page at default 12,000 and at most 40,000 UTF-16 code units", () => {
    expect(PLUGIN_CATALOG_CONTENT_DEFAULT_CHARS).toBe(12_000);
    expect(PLUGIN_CATALOG_CONTENT_MAX_CHARS).toBe(40_000);
    const target = { novelId: 1, episodeId: 2 };
    expect(CatalogEpisodeReadArgsSchema.safeParse({ ...target, maxChars: 40_000 }).success).toBe(true);
    expect(CatalogEpisodeReadArgsSchema.safeParse({ ...target, maxChars: 40_001 }).success).toBe(false);
    expect(CatalogEpisodeReadArgsSchema.safeParse({ ...target, maxChars: 999 }).success).toBe(false);
    expect(CatalogEpisodeReadArgsSchema.safeParse({ ...target, maxChars: 12_000.5 }).success).toBe(false);
    expect(CatalogEpisodeReadArgsSchema.safeParse(target).success).toBe(true);
    expect(CatalogEpisodeReadArgsSchema.safeParse({ ...target, cursor: "" }).success).toBe(false);
    expect(CatalogEpisodeReadArgsSchema.safeParse({ ...target, cursor: "x".repeat(2049) }).success).toBe(false);
  });

  it("a scan takes a novel and a cursor, and nothing else - no episode filter to narrow the checks with", () => {
    expect(CatalogEpisodeScanArgsSchema.safeParse({ novelId: 1 }).success).toBe(true);
    expect(CatalogEpisodeScanArgsSchema.safeParse({ novelId: 1, cursor: TAG }).success).toBe(true);
    for (const extra of [{ novelId: 1, checks: ["package_overlap"] }, { novelId: 1, episodeIds: [3] }, { cursor: TAG }]) {
      expect(CatalogEpisodeScanArgsSchema.safeParse(extra).success).toBe(false);
    }
  });
});

describe("002B tools/list inputSchema", () => {
  it("advertises every 002B tool as a closed object whose required fields are exactly the non-optional arguments", () => {
    const expected = {
      "catalog.novel.list": [],
      "catalog.novel.get": ["novelId"],
      "catalog.category.list": [],
      "catalog.episode.list": ["novelId"],
      "catalog.episode.get": ["novelId", "episodeId"],
      "catalog.episode.read": ["novelId", "episodeId"],
      "catalog.episode.scan": ["novelId"],
    };
    for (const name of Object.keys(expected)) {
      const schema = CATALOG_TOOL_JSON_SCHEMAS[name as keyof typeof CATALOG_TOOL_JSON_SCHEMAS];
      expect(schema.type, name).toBe("object");
      expect(schema.additionalProperties, name).toBe(false);
      // zod leaves `required` out when every argument is optional.
      expect(schema.required ?? [], name).toEqual(expected[name as keyof typeof expected]);
      expect(schema.properties, name).not.toHaveProperty("actorUserId");
      expect(schema.properties, name).not.toHaveProperty("ownerUserId");
      expect(JSON.stringify(schema), name).not.toContain("$schema");
    }
  });

  it("promises the limits the server enforces", () => {
    const read = CATALOG_TOOL_JSON_SCHEMAS["catalog.episode.read"];
    const maxChars = (read.properties as Record<string, { maximum?: number; minimum?: number }>).maxChars;
    expect(maxChars?.maximum).toBe(PLUGIN_CATALOG_CONTENT_MAX_CHARS);
    const list = CATALOG_TOOL_JSON_SCHEMAS["catalog.episode.list"];
    const pageSize = (list.properties as Record<string, { maximum?: number; minimum?: number; type?: string }>).pageSize;
    expect(pageSize?.maximum).toBe(PLUGIN_CATALOG_PAGE_MAX_SIZE);
    expect(pageSize?.type).toBe("integer");
    expect((list.properties as Record<string, { type?: string }>).isPublished?.type).toBe("boolean");
  });

  it("names the three catalog scopes in the registry, after the thirteen existing ones", () => {
    expect(PLUGIN_PERMISSION_SCOPES.slice(13, 16)).toEqual(["catalog:read", "episode:read", "episode_content:read"]);
    // 002C appends its two write scopes after the 002B reads; 002D its binding scope after those.
    expect(PLUGIN_PERMISSION_SCOPES.slice(16)).toEqual(["catalog:write", "episode:write", "workspace:write"]);
    expect(PLUGIN_PERMISSION_SCOPES).toHaveLength(19);
    expect(Object.keys(PLUGIN_CAPABILITIES)).toHaveLength(41);
  });
});

// ---------------------------------------------------------------------------
// cursors
// ---------------------------------------------------------------------------

describe("catalog.episode.read cursor", () => {
  const issued = encodeEpisodeReadCursor({ v: 1, e: 41, o: 12_000, r: TAG, p: "fedcba9876543210" });

  it("decodes a cursor this server issued", () => {
    expect(decodeEpisodeReadCursor(issued)).toEqual({ v: 1, e: 41, o: 12_000, r: TAG, p: "fedcba9876543210" });
  });

  it("returns null for anything that is not a cursor this server issued", () => {
    for (const value of [
      "",
      "not-a-cursor",
      base64("[1,2]"),
      base64("null"),
      base64('{"v":2,"e":41,"o":1,"r":"' + TAG + '","p":"' + TAG + '"}'),
      base64('{"v":1,"e":41,"o":-1,"r":"' + TAG + '","p":"' + TAG + '"}'),
      base64('{"v":1,"e":41,"o":1,"r":"abc","p":"' + TAG + '"}'),
      base64('{"v":1,"e":41,"o":1,"r":"' + TAG + '","p":"' + TAG + '","extra":true}'),
      base64('{"v":1,"e":41,"o":1}'),
      // A scan cursor is not an episode-text cursor.
      encodeCatalogScanCursor({ v: 1, n: 9, o: 100, t: TAG }),
    ]) {
      expect(decodeEpisodeReadCursor(value), value).toBeNull();
    }
  });

  it("carries no text and no token", () => {
    expect(issued).not.toContain("Bearer");
    expect(Object.keys(decodeEpisodeReadCursor(issued) as object).sort()).toEqual(["e", "o", "p", "r", "v"]);
  });
});

describe("catalogPrincipalTag", () => {
  it("differs per user, per client and per episode, and is not reversible into them", () => {
    const base = catalogPrincipalTag({ userId: 42, clientId: "plg_a" }, 41);
    expect(base).toMatch(/^[0-9a-f]{16}$/);
    expect(catalogPrincipalTag({ userId: 43, clientId: "plg_a" }, 41)).not.toBe(base);
    expect(catalogPrincipalTag({ userId: 42, clientId: "plg_b" }, 41)).not.toBe(base);
    expect(catalogPrincipalTag({ userId: 42, clientId: "plg_a" }, 42)).not.toBe(base);
    // The same caller and episode: the same tag, so its own cursor continues.
    expect(catalogPrincipalTag({ userId: 42, clientId: "plg_a" }, 41)).toBe(base);
    expect(base).not.toContain("42");
  });
});

describe("catalog.episode.scan cursor", () => {
  it("decodes a cursor this server issued, and nothing else", () => {
    const issued = encodeCatalogScanCursor({ v: 1, n: 9, o: 100, t: TAG });
    expect(decodeCatalogScanCursor(issued)).toEqual({ v: 1, n: 9, o: 100, t: TAG });
    for (const value of [
      "not-a-cursor",
      base64("[1,2]"),
      base64("null"),
      base64('{"v":1,"n":9,"o":0,"t":"' + TAG + '"}'),
      base64('{"v":1,"n":9,"o":100}'),
      base64('{"v":1,"n":9,"o":100,"t":"' + TAG + '","e":1}'),
      encodeEpisodeReadCursor({ v: 1, e: 41, o: 1, r: TAG, p: TAG }),
    ]) {
      expect(decodeCatalogScanCursor(value), value).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// catalog.episode.read - page cutting
// ---------------------------------------------------------------------------

function readAll(content: string, maxChars: number): string[] {
  const pages: string[] = [];
  let offset = 0;
  for (let guard = 0; guard < 100_000; guard += 1) {
    const page = cutEpisodeText(content, offset, maxChars);
    pages.push(page.text);
    if (!page.hasMore) return pages;
    // Every next page starts exactly where a page may start.
    if (page.end <= offset) throw new Error("a page made no progress");
    offset = page.end;
  }
  throw new Error("too many pages");
}

describe("cutEpisodeText", () => {
  it("returns a text that fits in one page whole, with nothing more", () => {
    expect(cutEpisodeText("สวัสดี", 0, 12_000)).toEqual({ text: "สวัสดี", end: 6, hasMore: false });
    expect(cutEpisodeText("", 0, 12_000)).toEqual({ text: "", end: 0, hasMore: false });
    expect(cutEpisodeText("abcde", 5, 12_000)).toEqual({ text: "", end: 5, hasMore: false });
  });

  it("cuts at the page size and says that more follows", () => {
    expect(cutEpisodeText("abcdefgh", 0, 3)).toEqual({ text: "abc", end: 3, hasMore: true });
    expect(cutEpisodeText("abcdefgh", 3, 3)).toEqual({ text: "def", end: 6, hasMore: true });
    expect(cutEpisodeText("abcdefgh", 6, 3)).toEqual({ text: "gh", end: 8, hasMore: false });
  });

  it("paginates plain ASCII and Thai text without losing or repeating a code unit", () => {
    const thai = "นายพรานหนุ่มเดินนำทางพวกเขาข้ามสะพานไม้เก่า ที่มีแผ่นไม้แตกอยู่หลายแผ่น ".repeat(60);
    for (const content of ["abcdefghij".repeat(500), thai]) {
      for (const maxChars of [1, 2, 7, 97, 1_000, 12_000, 40_000]) {
        const pages = readAll(content, maxChars);
        expect(pages.join(""), `maxChars ${maxChars}`).toBe(content);
        // Only the last page may be shorter than asked for.
        expect(pages.slice(0, -1).every(page => page.length >= 1)).toBe(true);
      }
    }
  });

  it("never ends a page between the two halves of an emoji (a surrogate pair)", () => {
    // 12 emoji, 24 code units: a 5-unit page would otherwise end inside the 3rd.
    const content = "😀".repeat(12);
    const pages = readAll(content, 5);
    expect(pages.join("")).toBe(content);
    for (const page of pages) {
      const last = page.charCodeAt(page.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff, "a page must not end on a lone high surrogate").toBe(false);
      expect(page.charCodeAt(0) >= 0xdc00, "a page must not start on a lone low surrogate").toBe(false);
    }
    expect(cutEpisodeText("ab😀cd", 0, 3)).toEqual({ text: "ab", end: 2, hasMore: true });
    expect(cutEpisodeText("ab😀cd", 2, 1)).toEqual({ text: "😀", end: 4, hasMore: true });
  });

  it("never starts a page with a Thai combining mark - the base character moves with it", () => {
    // "ก" + mai ek (U+0E48): the cut must not fall between the two.
    const cluster = "ก็";
    const content = "ab".concat(cluster, "cd");
    expect(content.length).toBe(6);
    // A 3-unit page would start the next page on the mark.
    expect(cutEpisodeText(content, 0, 3)).toEqual({ text: "ab", end: 2, hasMore: true });
    expect(cutEpisodeText(content, 2, 1)).toEqual({ text: cluster, end: 4, hasMore: true });
    expect(cutEpisodeText(content, 4, 10)).toEqual({ text: "cd", end: 6, hasMore: false });
    // A whole page of clusters, cut wherever: every page starts on a base character.
    const story = "ก็ข็ค็".repeat(40);
    const pages = readAll(story, 7);
    expect(pages.join("")).toBe(story);
    for (const page of pages.slice(1)) {
      expect(page.charCodeAt(0)).toBe(0x0e01);
    }
  });

  it("keeps an emoji with its skin tone, and a ZWJ sequence whole, when the page is too small for it", () => {
    const thumbsUp = "👍🏽"; // 4 code units
    expect(cutEpisodeText("x".concat(thumbsUp, "y"), 1, 3)).toEqual({ text: thumbsUp, end: 5, hasMore: true });
    const family = "👨‍🦰"; // man, ZWJ, red hair: 5 code units
    expect(cutEpisodeText("a".concat(family, "b"), 1, 2)).toEqual({ text: family, end: 6, hasMore: true });
    // The joiner stays with what follows it even when the page has room.
    expect(cutEpisodeText("👨‍🦰abc", 0, 3)).toEqual({ text: "👨‍🦰", end: 5, hasMore: true });
    for (const content of ["👍🏽👎🏽".repeat(30), "👨‍🦰👩‍🦳".repeat(30)]) {
      for (const maxChars of [1, 2, 3, 4, 5, 6, 11]) {
        const pages = readAll(content, maxChars);
        expect(pages.join(""), `maxChars ${maxChars}`).toBe(content);
        // The code units of a character are never split across two pages.
        for (let index = 1; index < pages.length; index += 1) {
          const previous = pages[index - 1];
          const last = previous.charCodeAt(previous.length - 1);
          expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
          expect(pages[index].charCodeAt(0) >= 0xdc00).toBe(false);
          expect(pages[index].charCodeAt(0)).not.toBe(0x200d);
        }
      }
    }
  });

  it("always makes progress, even when the first character is larger than the page", () => {
    const page = cutEpisodeText("👨‍🦰xyz", 0, 1);
    expect(page.end).toBeGreaterThan(0);
    expect(page.text).toBe("👨‍🦰");
  });
});

describe("isCharacterBoundary", () => {
  // a, b, one emoji (2 units), ก + mai ek (2 units), c
  const text = "ab😀ก็c";

  it("is true at the start, the end, and every whole character", () => {
    expect(text.length).toBe(7);
    expect([0, 1, 2, 4, 6, 7].map(offset => isCharacterBoundary(text, offset))).toEqual([true, true, true, true, true, true]);
  });

  it("is false inside a surrogate pair, before a combining mark, and outside the text", () => {
    expect(isCharacterBoundary(text, 3)).toBe(false);
    expect(isCharacterBoundary(text, 5)).toBe(false);
    expect(isCharacterBoundary(text, -1)).toBe(false);
    expect(isCharacterBoundary(text, 8)).toBe(false);
  });
});

describe("catalogAnswerBytes", () => {
  it("measures the serialized answer in UTF-8 bytes, not characters", () => {
    expect(catalogAnswerBytes({ a: "abc" })).toBe(Buffer.byteLength(JSON.stringify({ a: "abc" }), "utf8"));
    // Thai takes three bytes per character.
    expect(catalogAnswerBytes("ก")).toBe(5);
    expect(catalogAnswerBytes("abc")).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// catalog.episode.scan - numbering analysis
// ---------------------------------------------------------------------------

describe("catalogNumberKey", () => {
  it("reads 005, 5 and 5.0 as one number", () => {
    expect(catalogNumberKey("005")).toBe(catalogNumberKey("5"));
    expect(catalogNumberKey("5.0")).toBe(catalogNumberKey("5"));
    expect(catalogNumberKey(" 5 ")).toBe(catalogNumberKey("5"));
    expect(catalogNumberKey("5.50")).toBe(catalogNumberKey("5.5"));
    expect(catalogNumberKey("12")).not.toBe(catalogNumberKey("12.5"));
  });

  it("is null for anything that is not a plain number", () => {
    for (const value of ["", "บทที่ 5", "5 - 9", "ตอนพิเศษ", "5a", "-5", "1e5", "๕"]) {
      expect(catalogNumberKey(value), value).toBeNull();
    }
  });
});

describe("analyzeCatalogEpisodes", () => {
  it("a healthy novel - chapters, then a package that covers the next ones - has no finding", () => {
    const result = scan([chapter("1"), chapter("2"), chapter("3"), pack("4 - 6"), chapter("7")]);
    expect(result.findings).toEqual([]);
    // Episode rows: four chapters and one package, all published.
    expect(result.counts).toEqual({ published: 5, drafts: 0, packages: 1, chapters: 4, mappedChapters: 0 });
    expect(result.checks.map(check => [check.name, check.status])).toEqual([
      ["episode_numbers", "ran"],
      ["package_ranges", "ran"],
      ["published_coverage", "ran"],
      ["package_mapping", "ran"],
    ]);
  });

  it("reports one chapter number held by several chapters - aliases included - as an error", () => {
    // (Chapters 1 - 4 are missing too: that is the next test's finding.)
    const result = scan([chapter("1"), chapter("5"), chapter("005"), chapter("6"), chapter("5.0")]);
    const duplicates = result.findings.filter(finding => finding.kind === "duplicate_number");
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toMatchObject({
      kind: "duplicate_number",
      severity: "error",
      episodeIds: [2, 3, 5],
      episodeNumbers: ["5", "005", "5.0"],
      range: { start: 5, end: 5 },
    });
    expect(duplicates[0]?.message).toBe("Chapter number 5 is held by 3 episodes (5, 005, 5.0).");
  });

  it("a draft with the same number as a published chapter is still a duplicate", () => {
    expect(kindsOf([chapter("1"), chapter("2"), chapter("3"), chapter("03", false)])).toEqual(["duplicate_number"]);
  });

  it("reports chapters that no published episode covers - a gap in the middle, several in a row, and a catalog that does not start at 1", () => {
    const middle = scan([chapter("1"), chapter("2"), chapter("4")]).findings;
    expect(middle).toHaveLength(1);
    expect(middle[0]).toMatchObject({ kind: "missing_range", severity: "warning", range: { start: 3, end: 3 } });
    expect(middle[0]?.message).toBe("Chapter 3 is not published: no published chapter and no published package covers it.");

    const run = scan([chapter("1"), chapter("2"), chapter("7")]).findings[0];
    expect(run).toMatchObject({ kind: "missing_range", range: { start: 3, end: 6 } });
    expect(run?.message).toBe("Chapters 3 - 6 are not published: no published chapter and no published package covers them.");

    const start = scan([chapter("3"), chapter("4")]).findings[0];
    expect(start).toMatchObject({ kind: "missing_range", range: { start: 1, end: 2 } });
  });

  it("counts a draft as a gap when the chapters after it are published, and nothing is expected before the first published chapter of a draft-only novel", () => {
    expect(scan([chapter("1"), chapter("2"), chapter("3", false), chapter("4")]).findings).toMatchObject([
      { kind: "missing_range", range: { start: 3, end: 3 } },
    ]);
    // Leading drafts are work in progress, not a hole in the catalog.
    expect(scan([chapter("1"), chapter("2"), chapter("3", false)]).findings).toEqual([]);
    // Nothing published yet: nothing a reader could miss.
    expect(scan([chapter("1", false), chapter("5", false)]).findings).toEqual([]);
  });

  it("a published package covers the chapters in its range; a draft package covers nothing yet", () => {
    const covered = [chapter("1"), chapter("2"), pack("3 - 5"), chapter("6")];
    expect(scan(covered).findings).toEqual([]);
    expect(scan([chapter("1"), chapter("2"), pack("3 - 5", false), chapter("6")]).findings).toMatchObject([
      { kind: "missing_range", range: { start: 3, end: 5 } },
    ]);
    // The range is inclusive: "1 - 3" then "4 - 6" leaves no chapter out.
    expect(scan([pack("1 - 3"), pack("4 - 6")]).findings).toEqual([]);
  });

  it("reports overlapping packages once per pair, with the chapters they share", () => {
    const result = scan([pack("1 - 50"), pack("41 - 80")]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      kind: "package_overlap",
      severity: "error",
      episodeIds: [1, 2],
      episodeNumbers: ["1 - 50", "41 - 80"],
      range: { start: 41, end: 50 },
    });
    // Adjacent ranges do not overlap.
    expect(kindsOf([pack("1 - 50"), pack("51 - 100")])).toEqual([]);
    // The same range written differently is still an overlap.
    expect(scan([pack("1 - 50"), pack("001 - 050")]).findings[0]).toMatchObject({ kind: "package_overlap" });
    // Three mutually overlapping packages: three pairs.
    expect(scan([pack("1 - 10"), pack("5 - 15"), pack("9 - 20")]).findings).toHaveLength(3);
  });

  it("reads a package by its number where the sale mode column is missing, the way the reader does", () => {
    // saleMode null + a range number: a legacy package, not a chapter with a strange number.
    expect(scan([pack("1 - 5")]).findings).toEqual([]);
    const legacy = withIds([
      { id: 0, episodeNumber: "1 - 5", saleMode: null, isPublished: true, hasLegacyFile: false },
    ]);
    const result = analyzeCatalogEpisodes({ rows: legacy, mappings: [], limits: NO_LIMIT });
    expect(result.findings).toEqual([]);
    expect(result.counts.packages).toBe(1);
    // saleMode null + a legacy file: a package too.
    const file = analyzeCatalogEpisodes({
      rows: [{ id: 1, episodeNumber: "แพ็กเก่า", saleMode: null, isPublished: true, hasLegacyFile: true }],
      mappings: [],
      limits: NO_LIMIT,
    });
    expect(file.counts.packages).toBe(1);
    expect(file.findings.map(finding => finding.kind)).toEqual(["package_without_range"]);
  });
});

describe("analyzeCatalogEpisodes - package mapping", () => {
  it("a package mapped to the chapters in its range is the intended mapping: no finding, the chapters are counted", () => {
    const rows = withIds([pack("1 - 3"), chapter("1"), chapter("2"), chapter("3")]);
    const result = analyzeCatalogEpisodes({ rows, mappings: pairsOf([pack("1 - 3"), chapter("1"), chapter("2"), chapter("3")], new Set([2, 3, 4])), limits: NO_LIMIT });
    // Not duplicates, not an overlap, not a gap: nothing.
    expect(result.findings).toEqual([]);
    expect(result.counts.mappedChapters).toBe(3);
  });

  it("a mapped draft package with its split chapters is clean too - the mapping is what makes it intentional", () => {
    const result = scan([pack("1 - 3", false), chapter("1", false), chapter("2", false), chapter("3", false)], new Set([2, 3, 4]));
    expect(result.findings).toEqual([]);
  });

  it("a chapter inside a package range that is NOT mapped is reported, once per package, with every chapter it names", () => {
    // Ids: package 1, then chapters 1..5 as ids 2..6. Chapters "1", "2" and "4" are mapped.
    const rows = withIds([pack("1 - 5"), chapter("1"), chapter("2"), chapter("3"), chapter("4"), chapter("5")]);
    const result = analyzeCatalogEpisodes({ rows, mappings: pairsOf([pack("1 - 5")], new Set([2, 3, 5])), limits: NO_LIMIT });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      kind: "chapter_in_package_unmapped",
      severity: "warning",
      episodeIds: [1, 4, 6],
      episodeNumbers: ["1 - 5", "3", "5"],
      range: { start: 1, end: 5 },
    });
    expect(result.findings[0]?.message).toBe(
      '2 chapters lie inside package "1 - 5" (1 - 5) but the package does not open them: 3 (not mapped to a package), 5 (not mapped to a package).'
    );
    expect(result.counts.mappedChapters).toBe(3);
  });

  it("asks per package: a chapter mapped to ANOTHER package is still closed to a package whose range holds it", () => {
    // Ids: package "1 - 5" = 1, package "6 - 10" = 2, chapters "3" = 3 and "8" = 4.
    const rows = withIds([pack("1 - 5"), pack("6 - 10"), chapter("3"), chapter("8")]);
    // Chapter "3" lies inside "1 - 5" but is mapped to "6 - 10" only: the
    // reader opens it through "6 - 10", never through "1 - 5".
    const result = analyzeCatalogEpisodes({
      rows,
      mappings: [{ chapterEpisodeId: 3, packageEpisodeId: 2 }, { chapterEpisodeId: 4, packageEpisodeId: 2 }],
      limits: NO_LIMIT,
    });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      kind: "chapter_in_package_unmapped",
      severity: "warning",
      episodeIds: [1, 3],
      episodeNumbers: ["1 - 5", "3"],
      range: { start: 1, end: 5 },
    });
    expect(result.findings[0]?.message).toBe(
      '1 chapter lies inside package "1 - 5" (1 - 5) but the package does not open it: 3 (mapped to package "6 - 10").'
    );
    // Both chapters are opened by some package.
    expect(result.counts.mappedChapters).toBe(2);

    // Mapped to several other packages: they are all named.
    const several = analyzeCatalogEpisodes({
      rows: withIds([pack("1 - 5"), pack("6 - 10"), pack("11 - 15"), chapter("3")]),
      mappings: [{ chapterEpisodeId: 4, packageEpisodeId: 2 }, { chapterEpisodeId: 4, packageEpisodeId: 3 }],
      limits: NO_LIMIT,
    });
    expect(several.findings[0]?.message).toBe(
      '1 chapter lies inside package "1 - 5" (1 - 5) but the package does not open it: 3 (mapped to packages "6 - 10", "11 - 15").'
    );
  });

  it("overlapping packages: a chapter inside both ranges has to be mapped to both, or the other package is reported", () => {
    // Ids: "8 - 10" = 1, "9 - 12" = 2, chapters "8".."12" = 3..7.
    const rows = withIds([pack("8 - 10"), pack("9 - 12"), chapter("8"), chapter("9"), chapter("10"), chapter("11"), chapter("12")]);
    const toFirst = [3, 4, 5].map(id => ({ chapterEpisodeId: id, packageEpisodeId: 1 }));
    const toSecond = [6, 7].map(id => ({ chapterEpisodeId: id, packageEpisodeId: 2 }));

    // Chapters 9 and 10 are inside both ranges but opened by "8 - 10" only.
    // (The chapters before 8 are missing too - not what this test is about.)
    const mappingFindings = (result: CatalogEpisodeAnalysis) =>
      result.findings.filter(finding => finding.kind !== "missing_range").map(finding => [finding.kind, finding.message]);
    const split = analyzeCatalogEpisodes({ rows, mappings: toFirst.concat(toSecond), limits: NO_LIMIT });
    expect(mappingFindings(split)).toEqual([
      ["package_overlap", 'Package "8 - 10" overlaps package "9 - 12" on chapters 9 - 10.'],
      [
        "chapter_in_package_unmapped",
        '2 chapters lie inside package "9 - 12" (9 - 12) but the package does not open them: 9 (mapped to package "8 - 10"), 10 (mapped to package "8 - 10").',
      ],
    ]);
    expect(split.counts.mappedChapters).toBe(5);

    // Both packages open the shared chapters: the overlap is still an error,
    // but no package is missing a chapter.
    const shared = [{ chapterEpisodeId: 4, packageEpisodeId: 2 }, { chapterEpisodeId: 5, packageEpisodeId: 2 }];
    const both = analyzeCatalogEpisodes({ rows, mappings: toFirst.concat(toSecond, shared), limits: NO_LIMIT });
    expect(mappingFindings(both)).toEqual([["package_overlap", 'Package "8 - 10" overlaps package "9 - 12" on chapters 9 - 10.']]);
    expect(both.counts.mappedChapters).toBe(5);
  });

  it("honors a mapping row only with a lineage the reader could use: a chapter of this novel, a package of this novel, never itself", () => {
    // Ids: package "1 - 3" = 1, package without a range = 2, chapters "1".."3" = 3..5.
    const rows = withIds([pack("1 - 3"), pack("แพ็กพิเศษ"), chapter("1"), chapter("2"), chapter("3")]);
    const result = analyzeCatalogEpisodes({
      rows,
      mappings: [
        // The reader skips a row that maps an episode to itself.
        { chapterEpisodeId: 3, packageEpisodeId: 3 },
        // The package end is a chapter of this novel, an unknown id, a package.
        { chapterEpisodeId: 4, packageEpisodeId: 5 },
        { chapterEpisodeId: 5, packageEpisodeId: 999 },
        { chapterEpisodeId: 2, packageEpisodeId: 1 },
        // The chapter end is not a chapter of this novel.
        { chapterEpisodeId: 999, packageEpisodeId: 1 },
      ],
      limits: NO_LIMIT,
    });
    const mapping = result.findings.filter(finding => finding.kind === "chapter_in_package_unmapped");
    expect(mapping.map(finding => finding.message)).toEqual([
      '3 chapters lie inside package "1 - 3" (1 - 3) but the package does not open them: 1 (not mapped to a package), 2 (not mapped to a package), 3 (not mapped to a package).'
    ]);
    expect(result.counts.mappedChapters).toBe(0);
  });

  it("catalogSaleMode is the reader's resolveSaleMode over a row that knows only whether a legacy file exists", () => {
    // The stored mode wins, whatever else the row carries.
    expect(catalogSaleMode({ saleMode: "chapter", hasLegacyFile: true, episodeNumber: "8 - 10" })).toBe("chapter");
    expect(catalogSaleMode({ saleMode: "package", hasLegacyFile: false, episodeNumber: "8" })).toBe("package");
    // No stored mode: a legacy file makes a package (as true, 1 or "1").
    expect(catalogSaleMode({ saleMode: null, hasLegacyFile: true, episodeNumber: "แพ็กเก่า" })).toBe("package");
    expect(catalogSaleMode({ saleMode: null, hasLegacyFile: 1, episodeNumber: "แพ็กเก่า" })).toBe("package");
    expect(catalogSaleMode({ saleMode: null, hasLegacyFile: "1", episodeNumber: "แพ็กเก่า" })).toBe("package");
    // ... then a range-style number.
    expect(catalogSaleMode({ saleMode: null, hasLegacyFile: false, episodeNumber: " 8 - 10 " })).toBe("package");
    // Otherwise a chapter.
    expect(catalogSaleMode({ saleMode: null, hasLegacyFile: false, episodeNumber: "แพ็กเก่า" })).toBe("chapter");
    expect(catalogSaleMode({ saleMode: null, hasLegacyFile: 0, episodeNumber: "8" })).toBe("chapter");
  });

  it("a legacy package - no stored mode, but a legacy file or a range number - takes part in the mapping analysis as a package", () => {
    // Ids: "1 - 3" = 1 (known by its number), "4 - 6" = 2 (known by its file), chapters "1".."6" = 3..8.
    const legacy = (id: number, episodeNumber: string, hasLegacyFile: boolean): CatalogNumberingRow => ({
      id,
      episodeNumber,
      saleMode: null,
      isPublished: true,
      hasLegacyFile,
    });
    const rows = [
      legacy(1, "1 - 3", false),
      legacy(2, "4 - 6", true),
      chapter("1", true, 3),
      chapter("2", true, 4),
      chapter("3", true, 5),
      chapter("4", true, 6),
      chapter("5", true, 7),
      chapter("6", true, 8),
    ];
    const result = analyzeCatalogEpisodes({
      rows,
      mappings: [{ chapterEpisodeId: 3, packageEpisodeId: 1 }, { chapterEpisodeId: 4, packageEpisodeId: 1 }, { chapterEpisodeId: 5, packageEpisodeId: 1 }],
      limits: NO_LIMIT,
    });
    expect(result.counts).toMatchObject({ packages: 2, chapters: 6, mappedChapters: 3 });
    // The first legacy package opens its chapters; the second opens none of its range.
    expect(result.findings.map(finding => finding.kind)).toEqual(["chapter_in_package_unmapped"]);
    expect(result.findings[0]?.message).toContain('inside package "4 - 6" (4 - 6)');
  });

  it("a cut-short inventory: with the mappings whole a missing pair is still a fact; with them cut short nothing about pairs is said", () => {
    const rows = withIds([pack("1 - 5"), pack("6 - 10"), chapter("3"), chapter("8")]);
    const mappings = [{ chapterEpisodeId: 3, packageEpisodeId: 2 }, { chapterEpisodeId: 4, packageEpisodeId: 2 }];
    const episodesCut = analyzeCatalogEpisodes({ rows, mappings, limits: { ...NO_LIMIT, episodesTruncated: true } });
    expect(episodesCut.findings.map(finding => finding.kind)).toEqual(["chapter_in_package_unmapped"]);
    // The pair that is missing may be among the mapping rows that were not
    // read - even for a chapter that is mapped to another package.
    const mappingsCut = analyzeCatalogEpisodes({ rows, mappings, limits: { ...NO_LIMIT, mappingsTruncated: true } });
    expect(mappingsCut.findings).toEqual([]);
    expect(mappingsCut.counts.mappedChapters).toBe(2);
  });

  it("a chapter outside every package range is never unmapped-in-package, mapped or not", () => {
    expect(scan([pack("1 - 5"), chapter("6"), chapter("7")]).findings).toEqual([]);
  });

  it("lists at most a bounded number of episodes inside one finding, and says how many more there are", () => {
    const numbers: string[] = [];
    for (let n = 1; n <= PLUGIN_CATALOG_SCAN_LISTED + 10; n += 1) numbers.push(String(n));
    const rows = withIds([pack(`1 - ${numbers.length}`)].concat(numbers.map(number => chapter(number))));
    const finding = scan(rows).findings[0];
    expect(finding?.kind).toBe("chapter_in_package_unmapped");
    expect(finding?.episodeIds).toHaveLength(PLUGIN_CATALOG_SCAN_LISTED);
    expect(finding?.message).toContain("and 10 more");
  });
});

describe("analyzeCatalogEpisodes - what the numbering cannot place", () => {
  it("reports a chapter number that is not a number, and a package without a parsable range, as infos", () => {
    const result = scan([chapter("1"), chapter("ตอนพิเศษ"), pack("แพ็กพิเศษ")]);
    expect(result.findings).toEqual([
      expect.objectContaining({ kind: "package_without_range", severity: "info", episodeIds: [3], episodeNumbers: ["แพ็กพิเศษ"] }),
      expect.objectContaining({ kind: "non_numeric_number", severity: "info", episodeIds: [2], episodeNumbers: ["ตอนพิเศษ"] }),
    ]);
    expect(result.counts).toEqual({ published: 3, drafts: 0, packages: 1, chapters: 2, mappedChapters: 0 });
  });

  it("a decimal chapter number takes its place between the whole chapters around it", () => {
    // 1, 2, 2.5, 3: nothing a reader would miss.
    expect(scan([chapter("1"), chapter("2"), chapter("2.5"), chapter("3")]).findings).toEqual([]);
    // 1, 2.5, 4: whole chapters 2 and 3 are both missing.
    expect(scan([chapter("1"), chapter("2.5"), chapter("4")]).findings).toMatchObject([
      { kind: "missing_range", range: { start: 2, end: 2 } },
      { kind: "missing_range", range: { start: 3, end: 3 } },
    ]);
  });
});

describe("analyzeCatalogEpisodes - order, limits, determinism", () => {
  it("orders errors before warnings before infos, and each kind by the first episode it names", () => {
    const input = [chapter("ตอนพิเศษ"), chapter("1"), chapter("2"), chapter("7"), chapter("7"), chapter("9"), pack("แพ็กพิเศษ")];
    const result = scan(input);
    // Gaps: 3 - 6 and 8.
    expect(result.findings.map(finding => [finding.severity, finding.kind])).toEqual([
      ["error", "duplicate_number"],
      ["warning", "missing_range"],
      ["warning", "missing_range"],
      ["info", "package_without_range"],
      ["info", "non_numeric_number"],
    ]);
    // Row order does not matter: the findings are the same list.
    const reordered = scan([chapter("7"), chapter("9"), chapter("ตอนพิเศษ"), chapter("1"), pack("แพ็กพิเศษ"), chapter("2"), chapter("7")]);
    expect(reordered.findings.map(finding => finding.message)).toEqual(result.findings.map(finding => finding.message));
  });

  it("orderCatalogFindings keeps the given order inside one severity and kind", () => {
    const finding = (severity: "error" | "warning" | "info", message: string) => ({
      kind: "missing_range" as const,
      severity,
      message,
      episodeIds: [] as number[],
      episodeNumbers: [] as string[],
      range: null,
    });
    expect(orderCatalogFindings([finding("info", "c"), finding("error", "a"), finding("info", "d"), finding("warning", "b")]).map(entry => entry.message)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  it("stops comparing overlapping packages at the pair limit and says that the check is partial", () => {
    const five = scan(
      [pack("1 - 10"), pack("1 - 10", true), pack("1 - 10 ", true), pack("01 - 10"), pack("1 - 010")],
      NONE,
      { maxOverlapPairs: 3 }
    );
    expect(five.findings.filter(finding => finding.kind === "package_overlap")).toHaveLength(3);
    const ranges = five.checks.find(check => check.name === "package_ranges");
    expect(ranges?.status).toBe("partial");
    expect(ranges?.reason).toContain("more than 3 overlapping package pairs");
    expect(five.checks.map(check => check.status)).toEqual(["ran", "partial", "ran", "ran"]);
    // Without the limit every pair of three packages is compared.
    expect(scan([pack("1 - 10"), pack("01 - 10"), pack("1 - 010")]).findings).toHaveLength(3);
  });

  it("makes no finding that rows a size limit hid could disprove", () => {
    // Only the first episodes were read: chapter 2 may be among the rest.
    expect(kindsOf([chapter("1"), chapter("3")])).toEqual(["missing_range"]);
    const truncated = scan([chapter("1"), chapter("3")], NONE, { episodesTruncated: true });
    expect(truncated.findings).toEqual([]);
    expect(truncated.checks.map(check => check.status)).toEqual(["partial", "partial", "partial", "partial"]);
    expect(truncated.checks.map(check => check.reason)).toEqual([
      expect.stringContaining("only the first 10000 episodes were checked"),
      expect.stringContaining("only the first 10000 episodes were checked"),
      expect.stringContaining("no missing published range is reported"),
      expect.stringContaining("only the first 10000 episodes were checked"),
    ]);
    // A duplicate among the rows that were read is still a real duplicate.
    expect(scan([chapter("4"), chapter("04")], NONE, { episodesTruncated: true }).findings.map(finding => finding.kind)).toEqual(["duplicate_number"]);

    // Only the first mappings were read: chapter 2 may be mapped by one of
    // the rest, so neither "unmapped" nor the count of mapped chapters can
    // be trusted - the first is withheld and the second is a lower bound.
    const rows = [pack("1 - 3"), chapter("1", true, 2), chapter("2", true, 3)];
    expect(scan(rows, new Set([2])).findings.map(finding => finding.kind)).toEqual(["chapter_in_package_unmapped"]);
    const partialMappings = scan(rows, new Set([2]), { mappingsTruncated: true });
    expect(partialMappings.findings).toEqual([]);
    expect(partialMappings.counts.mappedChapters).toBe(1);
    const mapping = partialMappings.checks.find(check => check.name === "package_mapping");
    expect(mapping).toMatchObject({ status: "partial" });
    expect(mapping?.reason).toContain("no unmapped chapter is reported");
    // The other checks are not about mappings.
    expect(partialMappings.checks.map(check => check.status)).toEqual(["ran", "ran", "ran", "partial"]);
  });

  it("is deterministic for the same rows", () => {
    const input = [chapter("1"), chapter("2"), chapter("2"), chapter("5"), pack("4 - 8")];
    expect(scan(input).findings).toEqual(scan(input).findings);
  });

  it("an empty novel is complete with nothing to report", () => {
    expect(scan([])).toEqual({
      findings: [],
      checks: [
        { name: "episode_numbers", status: "ran", reason: null },
        { name: "package_ranges", status: "ran", reason: null },
        { name: "published_coverage", status: "ran", reason: null },
        { name: "package_mapping", status: "ran", reason: null },
      ],
      counts: { published: 0, drafts: 0, packages: 0, chapters: 0, mappedChapters: 0 },
    });
  });
});

describe("cutCatalogFindings", () => {
  const findings = orderCatalogFindings(
    Array.from({ length: PLUGIN_CATALOG_SCAN_FINDINGS_MAX * 2 + 25 }, (_, index) => ({
      kind: "duplicate_number" as const,
      severity: "error" as const,
      message: `finding ${index}`,
      episodeIds: [index + 1],
      episodeNumbers: [String(index)],
      range: null,
    }))
  );

  it("cuts a long list into pages of at most 100 and says where the next page starts", () => {
    const first = cutCatalogFindings(findings, 0);
    expect(first.findings).toHaveLength(100);
    expect(first.truncated).toBe(true);
    expect(first.nextOffset).toBe(100);
    const second = cutCatalogFindings(findings, 100);
    expect(second.findings).toHaveLength(100);
    expect(second.nextOffset).toBe(200);
    const last = cutCatalogFindings(findings, 200);
    expect(last.findings).toHaveLength(25);
    expect(last.truncated).toBe(false);
    expect(last.nextOffset).toBeNull();
    expect([first.tag, second.tag, last.tag]).toEqual([first.tag, first.tag, first.tag]);
  });

  it("a list that fits one page is not truncated and carries the same tag as its pages would", () => {
    const whole = cutCatalogFindings(findings.slice(0, 100), 0);
    expect(whole).toMatchObject({ truncated: false, nextOffset: null });
    expect(cutCatalogFindings(findings.slice(0, 3), 0).findings).toHaveLength(3);
    expect(cutCatalogFindings([], 0)).toMatchObject({ findings: [], truncated: false, nextOffset: null });
  });

  it("the tag follows the list: another list, or another order, is another tag", () => {
    const tag = cutCatalogFindings(findings, 0).tag;
    expect(tag).toMatch(/^[0-9a-f]{16}$/);
    expect(cutCatalogFindings(findings.slice(1), 0).tag).not.toBe(tag);
    const reordered = findings.slice();
    const moved = reordered.splice(5, 1)[0];
    reordered.push(moved as (typeof findings)[number]);
    expect(cutCatalogFindings(reordered, 0).tag).not.toBe(tag);
  });
});
