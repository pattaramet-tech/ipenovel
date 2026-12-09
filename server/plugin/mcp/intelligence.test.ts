import { describe, expect, it } from "vitest";
import { PLUGIN_CAPABILITIES, PLUGIN_V1_ENABLED_CAPABILITIES } from "../controlPlane";
import {
  ChapterReadArgsSchema,
  ContinuityScanArgsSchema,
  INTELLIGENCE_TOOL_SCHEMAS,
  IssueLogArgsSchema,
  IssueUpdateArgsSchema,
  NovelMemorySetArgsSchema,
  PLUGIN_CHAPTER_PAGE_MAX_CHARS,
  PLUGIN_CHAPTER_PAGE_MAX_LIMIT,
  PLUGIN_CHAPTER_PAGE_MIN_CHARS,
  ReviewCheckpointSetArgsSchema,
  StoryDataUpsertArgsSchema,
  StoryStandardsSetArgsSchema,
  assembleChapterPage,
  chapterPagePosition,
  decodeChapterReadCursor,
  decodeContinuityScanCursor,
  encodeContinuityScanCursor,
  intelligenceJsonSchema,
  type PluginChapterHeader,
  type PluginChapterParagraph,
} from "./intelligence";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function header(overrides: Partial<PluginChapterHeader> = {}): PluginChapterHeader {
  return {
    packId: 7,
    chapterId: 41,
    draftId: 900,
    version: 3,
    draftSha256: "a".repeat(64),
    sourceTabId: "tab-1",
    tabOrder: 1,
    title: "บทที่ 1",
    chapterNumber: "1",
    chapterTitle: "บทที่ 1",
    structuralSha256: "b".repeat(64),
    paragraphCount: 0,
    characterCount: 0,
    ...overrides,
  };
}

function rows(texts: readonly string[], startOrder = 1): PluginChapterParagraph[] {
  return texts.map((text, index) => ({
    paragraphKey: `key-${startOrder + index}`,
    paragraphFingerprint: `fp-${startOrder + index}`,
    paragraphOrder: startOrder + index,
    text,
  }));
}

function cursorFor(value: { d: number; o: number; c: number }): string {
  return Buffer.from(JSON.stringify({ v: 1, ...value }), "utf8").toString("base64url");
}

function base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

const SHA = "c".repeat(64);

// ---------------------------------------------------------------------------
// chapter.read cursor + page assembly
// ---------------------------------------------------------------------------

describe("chapter.read cursor", () => {
  it("decodes a cursor this server issued", () => {
    expect(decodeChapterReadCursor(cursorFor({ d: 900, o: 12, c: 0 }))).toEqual({ v: 1, d: 900, o: 12, c: 0 });
  });

  it("returns null for anything that is not a cursor this server issued", () => {
    for (const value of [
      "",
      "not-a-cursor",
      base64("[1,2]"),
      base64("null"),
      base64('{"v":2,"d":900,"o":1,"c":0}'),
      base64('{"v":1,"d":"900","o":1,"c":0}'),
      base64('{"v":1,"d":900,"o":-1,"c":0}'),
      base64('{"v":1,"d":900,"o":1,"c":0,"extra":true}'),
      base64('{"v":1,"d":900}'),
    ]) {
      expect(decodeChapterReadCursor(value), value).toBeNull();
    }
  });

  // IPE-PLUGIN-001E-R1: the scan cursor carries the window and the draft it
  // was cut for - and nothing an agent could add.
  it("decodes a continuity-scan cursor this server issued, and nothing else", () => {
    const cursor = encodeContinuityScanCursor({ v: 1, d: 900, w: 3 });
    expect(decodeContinuityScanCursor(cursor)).toEqual({ v: 1, d: 900, w: 3 });
    // A cursor that continues with the rest of an answer's findings, and the
    // list they were cut from.
    expect(
      decodeContinuityScanCursor(encodeContinuityScanCursor({ v: 1, d: 900, w: 3, o: 100, t: "0123456789abcdef" }))
    ).toEqual({ v: 1, d: 900, w: 3, o: 100, t: "0123456789abcdef" });
    // Not a chapter page cursor, and nothing edited.
    for (const value of [
      "not-a-cursor",
      base64("[1,2]"),
      base64("null"),
      cursorFor({ d: 900, o: 1, c: 0 }),
      base64('{"v":2,"d":900,"w":1}'),
      base64('{"v":1,"d":900,"w":-1}'),
      base64('{"v":1,"d":900,"w":1.5}'),
      base64('{"v":1,"d":900}'),
      base64('{"v":1,"d":900,"w":1,"o":-1}'),
      base64('{"v":1,"d":900,"w":1,"o":1.5}'),
      // A findings page goes together with the list it was cut from.
      base64('{"v":1,"d":900,"w":1,"o":100}'),
      base64('{"v":1,"d":900,"w":1,"t":"0123456789abcdef"}'),
      base64('{"v":1,"d":900,"w":1,"o":100,"t":"not-a-tag"}'),
      base64('{"v":1,"d":900,"w":1,"o":0,"t":"0123456789abcdef"}'),
      base64('{"v":1,"d":900,"w":1,"extra":true}'),
    ]) {
      expect(decodeContinuityScanCursor(value), value).toBeNull();
    }
  });

  it("starts a first page at the beginning of the chapter", () => {
    expect(chapterPagePosition(null)).toEqual({ afterParagraphOrder: 0, continueParagraphOrder: null, charOffset: 0 });
  });

  it("starts a paragraph cursor strictly after that paragraph", () => {
    expect(chapterPagePosition({ v: 1, d: 900, o: 12, c: 0 })).toEqual({
      afterParagraphOrder: 12,
      continueParagraphOrder: null,
      charOffset: 0,
    });
  });

  it("starts a split cursor ON the paragraph it was split in, at its character offset", () => {
    expect(chapterPagePosition({ v: 1, d: 900, o: 12, c: 480 })).toEqual({
      afterParagraphOrder: 11,
      continueParagraphOrder: 12,
      charOffset: 480,
    });
  });
});

describe("assembleChapterPage", () => {
  const page = (
    texts: readonly string[],
    options: { limit?: number; maxChars?: number; position?: ReturnType<typeof chapterPagePosition> } = {}
  ) =>
    assembleChapterPage({
      workspaceId: 5,
      header: header({ paragraphCount: texts.length, characterCount: texts.join("").length }),
      rows: rows(texts),
      position: options.position ?? chapterPagePosition(null),
      limit: options.limit ?? 40,
      maxChars: options.maxChars ?? 12_000,
    });

  it("returns the whole chapter in one page when it fits (no cursor, no more)", () => {
    const result = page(["สวัสดี", "ประโยคที่สอง", ""]);
    expect(result.paragraphs.map(paragraph => [paragraph.paragraphOrder, paragraph.text, paragraph.truncated])).toEqual([
      [1, "สวัสดี", false],
      [2, "ประโยคที่สอง", false],
      [3, "", false],
    ]);
    expect(result.page).toEqual({ limit: 40, maxChars: 12_000, returned: 3, nextCursor: null, hasMore: false });
  });

  it("carries the chapter + draft identity draft.edit and chapter.list use", () => {
    const result = page(["x"]);
    expect(result).toMatchObject({
      workspaceId: 5,
      packId: 7,
      chapterId: 41,
      draftId: 900,
      version: 3,
      draftSha256: "a".repeat(64),
      chapter: {
        sourceTabId: "tab-1",
        tabOrder: 1,
        title: "บทที่ 1",
        chapterNumber: "1",
        chapterTitle: "บทที่ 1",
        structuralSha256: "b".repeat(64),
        paragraphCount: 1,
        characterCount: 1,
      },
    });
    // Paragraph identity travels with the text: these are what an edit echoes back.
    expect(result.paragraphs[0]).toMatchObject({ paragraphKey: "key-1", paragraphFingerprint: "fp-1" });
  });

  it("returns exactly the documented page shape (no tenant or actor field beyond workspaceId)", () => {
    expect(Object.keys(page(["x"]))).toEqual([
      "workspaceId",
      "packId",
      "chapterId",
      "draftId",
      "version",
      "draftSha256",
      "chapter",
      "paragraphs",
      "page",
    ]);
  });

  it("cuts the page at the paragraph limit and points the cursor after the last paragraph returned", () => {
    // The store fetches limit + 1 rows so the assembler knows another page exists.
    const limit = 2;
    const all = rows(["one", "two", "three", "four"]);
    const first = assembleChapterPage({
      workspaceId: 5,
      header: header(),
      rows: all.slice(0, limit + 1),
      position: chapterPagePosition(null),
      limit,
      maxChars: 12_000,
    });
    expect(first.paragraphs.map(paragraph => paragraph.text)).toEqual(["one", "two"]);
    expect(first.page).toEqual({ limit: 2, maxChars: 12_000, returned: 2, nextCursor: cursorFor({ d: 900, o: 2, c: 0 }), hasMore: true });

    const position = chapterPagePosition(decodeChapterReadCursor(first.page.nextCursor!));
    const second = assembleChapterPage({
      workspaceId: 5,
      header: header(),
      rows: all.filter(row => row.paragraphOrder > position.afterParagraphOrder).slice(0, limit + 1),
      position,
      limit,
      maxChars: 12_000,
    });
    expect(second.paragraphs.map(paragraph => paragraph.text)).toEqual(["three", "four"]);
    expect(second.page.hasMore).toBe(false);
    expect(second.page.nextCursor).toBeNull();
  });

  it("does NOT report more when exactly limit paragraphs exist (the extra row is the only proof)", () => {
    const limit = 2;
    const result = assembleChapterPage({
      workspaceId: 5,
      header: header(),
      rows: rows(["one", "two"]),
      position: chapterPagePosition(null),
      limit,
      maxChars: 12_000,
    });
    expect(result.page).toEqual({ limit: 2, maxChars: 12_000, returned: 2, nextCursor: null, hasMore: false });
  });

  it("splits a paragraph that exceeds the character budget and marks the piece as truncated", () => {
    const long = "x".repeat(1500);
    const result = page([long, "never on this page"], { maxChars: 1000 });
    expect(result.paragraphs).toHaveLength(1);
    expect(result.paragraphs[0]).toMatchObject({ paragraphOrder: 1, text: "x".repeat(1000), truncated: true });
    expect(result.page.nextCursor).toBe(cursorFor({ d: 900, o: 1, c: 1000 }));
    expect(result.page.hasMore).toBe(true);
  });

  it("returns exactly the remainder of the split paragraph on the continuation page", () => {
    const long = "x".repeat(1500);
    const position = chapterPagePosition({ v: 1, d: 900, o: 1, c: 1000 });
    const result = assembleChapterPage({
      workspaceId: 5,
      header: header(),
      rows: rows([long, "next", "later"]),
      position,
      limit: 40,
      maxChars: 1000,
    });
    expect(result.paragraphs.map(paragraph => [paragraph.text, paragraph.truncated])).toEqual([
      ["x".repeat(500), false],
      ["next", false],
      ["later", false],
    ]);
    expect(result.page.hasMore).toBe(false);
  });

  it("keeps splitting one huge paragraph until it is exhausted", () => {
    const long = "y".repeat(2500);
    const chunks: string[] = [];
    let position = chapterPagePosition(null);
    for (let guard = 0; guard < 10; guard += 1) {
      const result = assembleChapterPage({
        workspaceId: 5,
        header: header(),
        rows: rows([long]).filter(row => row.paragraphOrder > position.afterParagraphOrder),
        position,
        limit: 40,
        maxChars: 1000,
      });
      chunks.push(...result.paragraphs.map(paragraph => paragraph.text));
      if (result.page.nextCursor === null) break;
      position = chapterPagePosition(decodeChapterReadCursor(result.page.nextCursor)!);
    }
    expect(chunks.map(chunk => chunk.length)).toEqual([1000, 1000, 500]);
    expect(chunks.join("")).toBe(long);
  });

  it("still reports more when the budget is used up exactly at a paragraph end", () => {
    const result = page(["ab", "cd", "ef"], { maxChars: 4 });
    expect(result.paragraphs.map(paragraph => paragraph.text)).toEqual(["ab", "cd"]);
    expect(result.page.hasMore).toBe(true);
    expect(result.page.nextCursor).toBe(cursorFor({ d: 900, o: 2, c: 0 }));
  });

  it("ends the page when the budget is used up exactly by the last paragraph", () => {
    const result = page(["ab", "cd"], { maxChars: 4 });
    expect(result.paragraphs.map(paragraph => paragraph.text)).toEqual(["ab", "cd"]);
    expect(result.page).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it("returns an empty page without a cursor when there is no row at the position", () => {
    const result = assembleChapterPage({
      workspaceId: 5,
      header: header(),
      rows: [],
      position: chapterPagePosition({ v: 1, d: 900, o: 99, c: 0 }),
      limit: 40,
      maxChars: 12_000,
    });
    expect(result.paragraphs).toEqual([]);
    expect(result.page).toEqual({ limit: 40, maxChars: 12_000, returned: 0, nextCursor: null, hasMore: false });
  });

  it("a full walk returns every character exactly once, in order, within the limits of every page", () => {
    const texts = [
      "",
      "x".repeat(50),
      "y".repeat(700),
      "",
      "z".repeat(1300),
      "w".repeat(10),
      ...Array.from({ length: 12 }, (_, index) => `p${index}`.repeat(37)),
    ];
    const all = rows(texts);
    const head = header({ paragraphCount: texts.length, characterCount: texts.join("").length });
    for (const [limit, maxChars] of [
      [3, 100],
      [2, 1000],
      [5, 999],
      [1, 40_000],
      [200, 1000],
    ] as const) {
      let position = chapterPagePosition(null);
      const collected: string[] = [];
      let pages = 0;
      for (;;) {
        // What the store returns: the rows strictly after the position, limit + 1 of them.
        const fetched = all.filter(row => row.paragraphOrder > position.afterParagraphOrder).slice(0, limit + 1);
        const result = assembleChapterPage({ workspaceId: 5, header: head, rows: fetched, position, limit, maxChars });
        pages += 1;
        expect(pages, `limit ${limit} / maxChars ${maxChars} never terminates`).toBeLessThan(200);
        expect(result.paragraphs.length).toBeLessThanOrEqual(limit);
        expect(result.paragraphs.reduce((total, paragraph) => total + paragraph.text.length, 0)).toBeLessThanOrEqual(maxChars);
        collected.push(...result.paragraphs.map(paragraph => paragraph.text));
        if (result.page.nextCursor === null) break;
        const cursor = decodeChapterReadCursor(result.page.nextCursor);
        expect(cursor).toMatchObject({ v: 1, d: 900 });
        position = chapterPagePosition(cursor!);
      }
      expect(collected.join(""), `limit ${limit} / maxChars ${maxChars}`).toBe(texts.join(""));
    }
  });
});

// ---------------------------------------------------------------------------
// tool argument schemas (strict - same schemas the workspace services validate with)
// ---------------------------------------------------------------------------

describe("tool argument schemas", () => {
  it("chapter.read takes a chapter and optional paging, and nothing else", () => {
    expect(ChapterReadArgsSchema.safeParse({ workspaceId: 1, chapterId: 2 }).success).toBe(true);
    expect(
      ChapterReadArgsSchema.safeParse({
        workspaceId: 1,
        chapterId: 2,
        cursor: "abc",
        limit: PLUGIN_CHAPTER_PAGE_MAX_LIMIT,
        maxChars: PLUGIN_CHAPTER_PAGE_MAX_CHARS,
      }).success
    ).toBe(true);
    for (const args of [
      { workspaceId: 1 },
      { workspaceId: 1, chapterId: 2, userId: 3 },
      { workspaceId: 1, chapterId: 2, limit: 0 },
      { workspaceId: 1, chapterId: 2, limit: PLUGIN_CHAPTER_PAGE_MAX_LIMIT + 1 },
      { workspaceId: 1, chapterId: 2, maxChars: PLUGIN_CHAPTER_PAGE_MIN_CHARS - 1 },
      { workspaceId: 1, chapterId: 2, maxChars: PLUGIN_CHAPTER_PAGE_MAX_CHARS + 1 },
      { workspaceId: 1, chapterId: 2.5 },
      { workspaceId: 1, chapterId: 2, cursor: "" },
    ]) {
      expect(ChapterReadArgsSchema.safeParse(args).success, JSON.stringify(args)).toBe(false);
    }
  });

  it("continuity.scan takes exactly one of novelId or packId, and a cursor only for a pack", () => {
    expect(ContinuityScanArgsSchema.safeParse({ workspaceId: 1, novelId: 2 }).success).toBe(true);
    expect(ContinuityScanArgsSchema.safeParse({ workspaceId: 1, packId: 2 }).success).toBe(true);
    expect(ContinuityScanArgsSchema.safeParse({ workspaceId: 1 }).success).toBe(false);
    expect(ContinuityScanArgsSchema.safeParse({ workspaceId: 1, novelId: 2, packId: 3 }).success).toBe(false);
    expect(ContinuityScanArgsSchema.safeParse({ workspaceId: 1, packId: 2, actorUserId: 9 }).success).toBe(false);
    expect(ContinuityScanArgsSchema.safeParse({ workspaceId: 1, packId: 2, cursor: "abc" }).success).toBe(true);
    expect(ContinuityScanArgsSchema.safeParse({ workspaceId: 1, novelId: 2, cursor: "abc" }).success).toBe(false);
    expect(ContinuityScanArgsSchema.safeParse({ workspaceId: 1, packId: 2, cursor: "" }).success).toBe(false);
  });

  it("novel_memory.set is a delta: at least one key, unique upsert keys, bounded", () => {
    const target = { workspaceId: 1, novelId: 2 };
    expect(NovelMemorySetArgsSchema.safeParse({ ...target, upsert: [{ key: "synopsis", content: "" }] }).success).toBe(true);
    expect(NovelMemorySetArgsSchema.safeParse({ ...target, removeKeys: ["synopsis"], expectedVersion: null }).success).toBe(true);
    expect(NovelMemorySetArgsSchema.safeParse({ ...target, upsert: [], removeKeys: [] }).success).toBe(false);
    expect(
      NovelMemorySetArgsSchema.safeParse({
        ...target,
        upsert: [
          { key: "a", content: "1" },
          { key: "a", content: "2" },
        ],
      }).success
    ).toBe(false);
    expect(NovelMemorySetArgsSchema.safeParse({ ...target, removeKeys: ["has space"] }).success).toBe(false);
    expect(
      NovelMemorySetArgsSchema.safeParse({
        ...target,
        upsert: Array.from({ length: 51 }, (_, index) => ({ key: `k${index}`, content: "x" })),
      }).success
    ).toBe(false);
    expect(NovelMemorySetArgsSchema.safeParse({ ...target, upsert: [{ key: "a", content: "x", userId: 5 }] }).success).toBe(false);
    expect(NovelMemorySetArgsSchema.safeParse({ ...target, removeKeys: ["a"], expectedVersion: 0 }).success).toBe(false);
  });

  it("story_standards.set rejects an empty document and a duplicate ruleId", () => {
    const target = { workspaceId: 1, novelId: 2 };
    expect(StoryStandardsSetArgsSchema.safeParse({ ...target, document: { language: "ไทย" } }).success).toBe(true);
    expect(StoryStandardsSetArgsSchema.safeParse({ ...target, document: {} }).success).toBe(false);
    expect(
      StoryStandardsSetArgsSchema.safeParse({
        ...target,
        document: {
          rules: [
            { ruleId: "pov", category: "style", statement: "third person" },
            { ruleId: "pov", category: "style", statement: "first person" },
          ],
        },
      }).success
    ).toBe(false);
    expect(StoryStandardsSetArgsSchema.safeParse({ ...target, document: { language: "ไทย", extra: true } }).success).toBe(false);
  });

  it("story_data.upsert takes the attributes of the entry's own kind only", () => {
    const target = { workspaceId: 1, novelId: 2 };
    expect(
      StoryDataUpsertArgsSchema.safeParse({
        ...target,
        entry: { kind: "character", entryKey: "hero", name: "วีรบุรุษ", attributes: { role: "protagonist" } },
      }).success
    ).toBe(true);
    expect(
      StoryDataUpsertArgsSchema.safeParse({ ...target, entry: { kind: "power_level", entryKey: "s", name: "S", sortOrder: 1 } }).success
    ).toBe(true);
    // A location has no `role`.
    expect(
      StoryDataUpsertArgsSchema.safeParse({ ...target, entry: { kind: "location", entryKey: "city", name: "เมือง", attributes: { role: "x" } } })
        .success
    ).toBe(false);
    expect(StoryDataUpsertArgsSchema.safeParse({ ...target, entry: { kind: "vehicle", entryKey: "car", name: "รถ" } }).success).toBe(
      false
    );
    expect(StoryDataUpsertArgsSchema.safeParse({ ...target, entry: { kind: "character", entryKey: "hero", name: "  " } }).success).toBe(
      false
    );
    // At most 30 free attributes.
    const attributes = Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`a${index}`, "v"]));
    expect(
      StoryDataUpsertArgsSchema.safeParse({ ...target, entry: { kind: "character", entryKey: "hero", name: "H", attributes: { attributes } } })
        .success
    ).toBe(false);
  });

  it("issue.log takes a bounded issue with a valid anchor and an 8+ character idempotency key", () => {
    const target = { workspaceId: 1, novelId: 2 };
    const issue = { category: "continuity", severity: "error", title: "แผลบนแก้มข้างสลับ", detail: "บทที่ 12 ระบุแผลซ้าย แต่บทที่ 14 เป็นขวา" };
    expect(IssueLogArgsSchema.safeParse({ ...target, issue, idempotencyKey: "review-1/ch12/scar" }).success).toBe(true);
    expect(IssueLogArgsSchema.safeParse({ ...target, issue, idempotencyKey: "short" }).success).toBe(false);
    expect(IssueLogArgsSchema.safeParse({ ...target, issue: { ...issue, category: "vibe" }, idempotencyKey: "review-1" }).success).toBe(
      false
    );
    expect(
      IssueLogArgsSchema.safeParse({ ...target, issue: { ...issue, actorUserId: 9 }, idempotencyKey: "review-1" }).success
    ).toBe(false);
    // sourceTabId needs its pack, a paragraph needs its chapter, a fingerprint its paragraph.
    const anchored = (anchor: Record<string, unknown>) =>
      IssueLogArgsSchema.safeParse({ ...target, issue: { ...issue, anchor }, idempotencyKey: "review-1" }).success;
    expect(anchored({ packId: 7, sourceTabId: "tab-1", chapterNumber: "12" })).toBe(true);
    expect(
      anchored({ packId: 7, sourceTabId: "tab-1", chapterNumber: "12", paragraphKey: SHA, paragraphFingerprint: SHA })
    ).toBe(true);
    expect(anchored({ sourceTabId: "tab-1" })).toBe(false);
    expect(anchored({ packId: 7, paragraphKey: SHA })).toBe(false);
    expect(anchored({ packId: 7, sourceTabId: "tab-1", paragraphFingerprint: SHA })).toBe(false);
    expect(anchored({ packId: 7, sourceTabId: "tab-1", paragraphKey: "not-a-sha" })).toBe(false);
  });

  it("issue.update requires expectedVersion and something to change (clearing the note is a change)", () => {
    const target = { workspaceId: 1, novelId: 2, issueId: 3 };
    expect(IssueUpdateArgsSchema.safeParse({ ...target, expectedVersion: 1, status: "fixed" }).success).toBe(true);
    expect(IssueUpdateArgsSchema.safeParse({ ...target, expectedVersion: 1, note: "แก้แล้วในบท 12" }).success).toBe(true);
    expect(IssueUpdateArgsSchema.safeParse({ ...target, expectedVersion: 1, note: null }).success).toBe(true);
    expect(IssueUpdateArgsSchema.safeParse({ ...target, expectedVersion: 1 }).success).toBe(false);
    expect(IssueUpdateArgsSchema.safeParse({ ...target, expectedVersion: 0, status: "fixed" }).success).toBe(false);
    expect(IssueUpdateArgsSchema.safeParse({ ...target, expectedVersion: 1, status: "closed" }).success).toBe(false);
    expect(IssueUpdateArgsSchema.safeParse({ ...target, status: "fixed" }).success).toBe(false);
    expect(IssueUpdateArgsSchema.safeParse({ ...target, expectedVersion: 1, status: "fixed", severity: "info" }).success).toBe(false);
  });

  it("review_checkpoint.set takes a cursor and bounded notes under a valid key", () => {
    const target = { workspaceId: 1, novelId: 2 };
    expect(ReviewCheckpointSetArgsSchema.safeParse({ ...target, cursor: { packId: 7, chapterNumber: "12" } }).success).toBe(true);
    expect(
      ReviewCheckpointSetArgsSchema.safeParse({
        ...target,
        checkpointKey: "pass-2",
        cursor: { reviewed: { packIds: [7], chapterNumbers: ["1", "2"] } },
        notes: "อ่านถึงบท 12",
        expectedVersion: 4,
      }).success
    ).toBe(true);
    expect(ReviewCheckpointSetArgsSchema.safeParse({ ...target, cursor: {}, notes: "x".repeat(20_001) }).success).toBe(false);
    expect(ReviewCheckpointSetArgsSchema.safeParse({ ...target, checkpointKey: "bad key", cursor: {} }).success).toBe(false);
    expect(ReviewCheckpointSetArgsSchema.safeParse({ ...target, cursor: { chapterNumber: 12 } }).success).toBe(false);
    expect(ReviewCheckpointSetArgsSchema.safeParse({ ...target, cursor: { reviewed: { packIds: [0] } } }).success).toBe(false);
    expect(ReviewCheckpointSetArgsSchema.safeParse({ workspaceId: 1, novelId: 2, userId: 5, cursor: {} }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// tools/list JSON Schema (derived from the schemas above)
// ---------------------------------------------------------------------------

const INTELLIGENCE_TOOLS = [
  "chapter.read",
  "continuity.scan",
  "issue.list",
  "issue.log",
  "issue.update",
  "novel_memory.get",
  "novel_memory.set",
  "review_checkpoint.get",
  "review_checkpoint.set",
  "story_data.list",
  "story_data.upsert",
  "story_standards.get",
  "story_standards.set",
] as const;

describe("001E advertised tools/list schema", () => {
  it("derives a schema for exactly the thirteen 001E tools, all registered and enabled", () => {
    expect(Object.keys(INTELLIGENCE_TOOL_SCHEMAS).sort()).toEqual([...INTELLIGENCE_TOOLS].sort());
    for (const name of INTELLIGENCE_TOOLS) {
      expect(PLUGIN_CAPABILITIES, name).toHaveProperty(name);
      expect(PLUGIN_V1_ENABLED_CAPABILITIES, name).toContain(name);
    }
  });

  it("advertises every tool as a CLOSED object in the subset the 001B-001D tools use", () => {
    for (const name of INTELLIGENCE_TOOLS) {
      const schema = intelligenceJsonSchema(INTELLIGENCE_TOOL_SCHEMAS[name]);
      expect(schema, name).toMatchObject({ type: "object", additionalProperties: false });
      expect(JSON.stringify(schema), name).not.toContain("$schema");
      expect(JSON.stringify(schema), name).not.toContain("propertyNames");
      // Every argument is addressed by workspaceId (and novelId for per-novel tools).
      expect(schema.properties, name).toHaveProperty("workspaceId");
      expect(schema.properties, name).not.toHaveProperty("userId");
      expect(schema.properties, name).not.toHaveProperty("actorUserId");
      const required = schema.required as string[];
      expect(required, name).toContain("workspaceId");
      for (const key of required) expect(schema.properties, `${name}.${key}`).toHaveProperty(key);
    }
  });

  it("keeps per-novel tools on (workspaceId, novelId) and the two chapter tools on their own ids", () => {
    const propertiesOf = (name: (typeof INTELLIGENCE_TOOLS)[number]) =>
      Object.keys(intelligenceJsonSchema(INTELLIGENCE_TOOL_SCHEMAS[name]).properties as Record<string, unknown>).sort();
    expect(propertiesOf("chapter.read")).toEqual(["chapterId", "cursor", "limit", "maxChars", "workspaceId"]);
    expect(propertiesOf("continuity.scan")).toEqual(["cursor", "novelId", "packId", "workspaceId"]);
    expect(propertiesOf("story_standards.get")).toEqual(["novelId", "workspaceId"]);
    expect(propertiesOf("novel_memory.set")).toEqual(["expectedVersion", "novelId", "removeKeys", "upsert", "workspaceId"]);
    expect(propertiesOf("issue.update")).toEqual(["expectedVersion", "issueId", "note", "novelId", "status", "workspaceId"]);
    expect(propertiesOf("story_data.upsert")).toEqual(["entry", "novelId", "workspaceId"]);
  });

  it("advertises the exact required list (what is optional stays optional)", () => {
    // issue.update: status/note are individually optional (either one is enough), expectedVersion is not.
    expect(intelligenceJsonSchema(INTELLIGENCE_TOOL_SCHEMAS["issue.update"]).required).toEqual([
      "workspaceId",
      "novelId",
      "issueId",
      "expectedVersion",
    ]);
    expect(intelligenceJsonSchema(INTELLIGENCE_TOOL_SCHEMAS["chapter.read"]).required).toEqual(["workspaceId", "chapterId"]);
    expect(intelligenceJsonSchema(INTELLIGENCE_TOOL_SCHEMAS["story_standards.set"]).required).toEqual([
      "workspaceId",
      "novelId",
      "document",
    ]);
  });

  it("is deterministic (the same schema always advertises the same JSON)", () => {
    for (const name of INTELLIGENCE_TOOLS) {
      expect(intelligenceJsonSchema(INTELLIGENCE_TOOL_SCHEMAS[name])).toEqual(
        intelligenceJsonSchema(INTELLIGENCE_TOOL_SCHEMAS[name])
      );
    }
  });

  it("tells the agent the bounds: page limits, the chapter/pack choice and the write preconditions", () => {
    const chapterRead = intelligenceJsonSchema(ChapterReadArgsSchema).properties as Record<string, Record<string, unknown>>;
    expect(chapterRead.limit).toMatchObject({ type: "integer", minimum: 1, maximum: PLUGIN_CHAPTER_PAGE_MAX_LIMIT });
    expect(chapterRead.maxChars).toMatchObject({
      type: "integer",
      minimum: PLUGIN_CHAPTER_PAGE_MIN_CHARS,
      maximum: PLUGIN_CHAPTER_PAGE_MAX_CHARS,
    });
    expect(chapterRead.cursor.description).toContain("nextCursor");

    const scan = intelligenceJsonSchema(ContinuityScanArgsSchema).properties as Record<string, Record<string, unknown>>;
    expect(scan.novelId.description).toContain("every pack");
    expect(scan.packId.description).toContain("one pack");
    // The continuation of a pack too large for one call: the same cursor
    // idiom as chapter.read, and optional like a page cursor.
    expect(scan.cursor.description).toContain("nextCursor");
    expect(intelligenceJsonSchema(ContinuityScanArgsSchema).required).toEqual(["workspaceId"]);

    const entry = intelligenceJsonSchema(StoryDataUpsertArgsSchema).properties as Record<string, Record<string, unknown>>;
    // One variant per story data kind, each closed and told apart by `kind`.
    expect(entry.entry.oneOf).toHaveLength(4);
    for (const variant of entry.entry.oneOf as Array<Record<string, unknown>>) {
      expect(variant).toMatchObject({ type: "object", additionalProperties: false });
      expect(variant.required).toEqual(["kind", "entryKey", "name"]);
    }
  });
});
