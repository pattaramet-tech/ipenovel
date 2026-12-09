import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  EMPTY_NOVEL_MEMORY_DOCUMENT,
  NovelMemoryDeltaSchema,
  STORY_ENTRY_FREE_ATTRIBUTE_MAX,
  STORY_MEMORY_MAX_DELTA,
  STORY_MEMORY_MAX_ENTRIES,
  StoryEntryUpsertSchema,
  StoryStandardsDocumentSchema,
  StoryKeySchema,
  applyNovelMemoryDelta,
  decodeStoryCursor,
  encodeStoryCursor,
  novelMemoryIndex,
  refineNovelMemoryDelta,
  sortJsonKeys,
  storyPayloadSha256,
} from "./storyContext.domain";

// IPE-PLUGIN-001E story context domain - the pure contracts shared by the
// workspace service and the plugin's tool arguments.

const memory = (entries: Array<[string, string]>) => ({ entries: entries.map(([key, content]) => ({ key, content })) });

describe("StoryKeySchema", () => {
  it("accepts a letter or digit first, then letters, digits and . _ : - (max 100 characters)", () => {
    for (const key of ["a", "Z9", "hero", "power.s", "loc:city", "a-b_c", "1", "x".repeat(100)]) {
      expect(StoryKeySchema.safeParse(key).success, key).toBe(true);
    }
  });

  it("rejects anything a path, a query or an empty identity could hide in", () => {
    for (const key of ["", ".hidden", "-dash", "_under", ":colon", "has space", "a/b", "a\\b", "ฮีโร่", "x".repeat(101), "a\nb"]) {
      expect(StoryKeySchema.safeParse(key).success, JSON.stringify(key)).toBe(false);
    }
  });
});

describe("StoryStandardsDocumentSchema", () => {
  it("fills the collections and defaults every rule to warning", () => {
    const parsed = StoryStandardsDocumentSchema.parse({
      language: "ไทย",
      rules: [{ ruleId: "pov", category: "style", statement: "มุมมองบุคคลที่สาม" }],
    });
    expect(parsed).toMatchObject({
      language: "ไทย",
      terminology: [],
      rules: [{ ruleId: "pov", category: "style", statement: "มุมมองบุคคลที่สาม", severity: "warning" }],
    });
    expect(parsed.summary).toBeUndefined();
    expect(parsed.tone).toBeUndefined();
  });

  it("a blank text is 'not set' - and a document with nothing set is rejected", () => {
    expect(StoryStandardsDocumentSchema.safeParse({}).success).toBe(false);
    expect(StoryStandardsDocumentSchema.safeParse({ summary: "   ", tone: "" }).success).toBe(false);
    expect(StoryStandardsDocumentSchema.parse({ language: "ไทย", tone: "   " }).tone).toBeUndefined();
    expect(StoryStandardsDocumentSchema.safeParse({ summary: "เรื่องย่อ", language: "  " }).success).toBe(true);
  });

  it("a ruleId may be used once only, and the issue names the duplicate", () => {
    const result = StoryStandardsDocumentSchema.safeParse({
      rules: [
        { ruleId: "pov", category: "style", statement: "a" },
        { ruleId: "pov", category: "plot", statement: "b" },
      ],
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(["rules", 1, "ruleId"]);
  });

  it("is closed and bounded", () => {
    expect(StoryStandardsDocumentSchema.safeParse({ language: "ไทย", extra: true }).success).toBe(false);
    expect(StoryStandardsDocumentSchema.safeParse({ summary: "x".repeat(4001) }).success).toBe(false);
    expect(
      StoryStandardsDocumentSchema.safeParse({
        rules: [{ ruleId: "pov", category: "style", statement: "x".repeat(1001) }],
      }).success
    ).toBe(false);
    expect(
      StoryStandardsDocumentSchema.safeParse({
        rules: Array.from({ length: 101 }, (_, index) => ({ ruleId: `r${index}`, category: "c", statement: "s" })),
      }).success
    ).toBe(false);
    expect(
      StoryStandardsDocumentSchema.safeParse({
        terminology: [{ preferred: "วีรบุรุษ", avoid: ["ฮีโร่"], note: "ใช้คำนี้เสมอ" }],
      }).success
    ).toBe(true);
  });
});

describe("NovelMemoryDeltaSchema + refineNovelMemoryDelta", () => {
  it("defaults both sides and needs at least one change", () => {
    expect(NovelMemoryDeltaSchema.parse({ upsert: [{ key: "a", content: "" }] })).toEqual({
      upsert: [{ key: "a", content: "" }],
      removeKeys: [],
    });
    expect(NovelMemoryDeltaSchema.safeParse({}).success).toBe(false);
    expect(NovelMemoryDeltaSchema.safeParse({ upsert: [], removeKeys: [] }).success).toBe(false);
  });

  it("the same key may not be upserted twice in one delta", () => {
    const result = NovelMemoryDeltaSchema.safeParse({
      upsert: [
        { key: "a", content: "1" },
        { key: "a", content: "2" },
      ],
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(["upsert", 1, "key"]);
  });

  it("bounds one delta", () => {
    const many = Array.from({ length: STORY_MEMORY_MAX_DELTA + 1 }, (_, index) => `k${index}`);
    expect(NovelMemoryDeltaSchema.safeParse({ removeKeys: many }).success).toBe(false);
    expect(
      NovelMemoryDeltaSchema.safeParse({ upsert: many.map(key => ({ key, content: "x" })) }).success
    ).toBe(false);
    expect(
      NovelMemoryDeltaSchema.safeParse({ removeKeys: many.slice(0, STORY_MEMORY_MAX_DELTA) }).success
    ).toBe(true);
  });

  it("the shared refinement also accepts the tool-argument shape (both sides optional)", () => {
    const issuesFor = (value: unknown) => {
      const issues: unknown[] = [];
      const ctx = { addIssue: (issue: unknown) => void issues.push(issue) } as never;
      refineNovelMemoryDelta(value as never, ctx);
      return issues;
    };
    expect(issuesFor({ upsert: [{ key: "a", content: "b" }] })).toEqual([]);
    expect(issuesFor({ removeKeys: ["a"] })).toEqual([]);
    expect(issuesFor({})).toHaveLength(1);
    expect(
      issuesFor({
        upsert: [
          { key: "a", content: "1" },
          { key: "a", content: "2" },
        ],
      })
    ).toHaveLength(1);
  });
});

describe("applyNovelMemoryDelta", () => {
  it("appends new keys, replaces existing keys in place and removes keys", () => {
    const current = memory([
      ["synopsis", "เรื่องย่อ"],
      ["facts", "ข้อเท็จจริง"],
    ]);
    const applied = applyNovelMemoryDelta(current, {
      upsert: [
        { key: "synopsis", content: "เรื่องย่อใหม่" },
        { key: "threads", content: "ปมที่ค้าง" },
      ],
      removeKeys: ["facts"],
    });
    expect(applied).toEqual({
      ok: true,
      changed: true,
      document: {
        entries: [
          { key: "synopsis", content: "เรื่องย่อใหม่" },
          { key: "threads", content: "ปมที่ค้าง" },
        ],
      },
    });
    // The caller's document is never mutated.
    expect(current.entries[0]?.content).toBe("เรื่องย่อ");
  });

  it("an upsert of a key that is also removed wins (the key is re-established)", () => {
    const applied = applyNovelMemoryDelta(memory([["a", "1"]]), {
      upsert: [{ key: "a", content: "2" }],
      removeKeys: ["a"],
    });
    expect(applied).toEqual({ ok: true, changed: true, document: memory([["a", "2"]]) });
  });

  it("an update that changes nothing says so (so the stored version does not move)", () => {
    expect(applyNovelMemoryDelta(memory([["a", "1"]]), { upsert: [{ key: "a", content: "1" }], removeKeys: [] })).toEqual({
      ok: true,
      changed: false,
      document: memory([["a", "1"]]),
    });
    expect(applyNovelMemoryDelta(EMPTY_NOVEL_MEMORY_DOCUMENT, { upsert: [], removeKeys: ["missing"] })).toEqual({
      ok: true,
      changed: false,
      document: EMPTY_NOVEL_MEMORY_DOCUMENT,
    });
  });

  it("refuses a result above the entry limit (ok: false, no document)", () => {
    const full = memory(Array.from({ length: STORY_MEMORY_MAX_ENTRIES }, (_, index) => [`k${index}`, "x"]));
    const applied = applyNovelMemoryDelta(full, { upsert: [{ key: "overflow", content: "x" }], removeKeys: [] });
    expect(applied).toEqual({ ok: false, reason: "STORY_MEMORY_LIMIT" });
    // Replacing an existing key at the limit is fine, and so is removing first.
    expect(applyNovelMemoryDelta(full, { upsert: [{ key: "k0", content: "y" }], removeKeys: [] }).ok).toBe(true);
    expect(
      applyNovelMemoryDelta(full, { upsert: [{ key: "overflow", content: "x" }], removeKeys: ["k0"] }).ok
    ).toBe(true);
  });
});

describe("novelMemoryIndex", () => {
  it("is the per-key character count - no content", () => {
    expect(novelMemoryIndex(memory([["synopsis", "abcdefgh"], ["facts", ""]]))).toEqual([
      { key: "synopsis", characters: 8 },
      { key: "facts", characters: 0 },
    ]);
  });
});

describe("StoryEntryUpsertSchema", () => {
  it("accepts the four kinds and fills each kind's attribute defaults", () => {
    const hero = StoryEntryUpsertSchema.parse({ kind: "character", entryKey: "hero", name: "วีรบุรุษ" });
    expect(hero).toMatchObject({
      kind: "character",
      entryKey: "hero",
      name: "วีรบุรุษ",
      status: "active",
      attributes: { aliases: [], attributes: {} },
    });
    expect(hero.summary).toBeUndefined();
    expect(hero.sortOrder).toBeUndefined();
    expect(hero.expectedVersion).toBeUndefined();
    expect(
      StoryEntryUpsertSchema.parse({
        kind: "timeline_event",
        entryKey: "fall",
        name: "ล่มสลาย",
        sortOrder: 3,
        attributes: { chapterNumber: "12", characterKeys: ["hero"], locationKey: "city" },
      })
    ).toMatchObject({
      kind: "timeline_event",
      sortOrder: 3,
      attributes: { characterKeys: ["hero"], locationKey: "city", attributes: {} },
    });
    for (const kind of ["location", "power_level"]) {
      expect(StoryEntryUpsertSchema.safeParse({ kind, entryKey: "k", name: "n" }).success, kind).toBe(true);
    }
  });

  it("attributes are those of the entry's own kind", () => {
    expect(
      StoryEntryUpsertSchema.safeParse({ kind: "location", entryKey: "city", name: "เมือง", attributes: { region: "เหนือ" } }).success
    ).toBe(true);
    expect(
      StoryEntryUpsertSchema.safeParse({ kind: "location", entryKey: "city", name: "เมือง", attributes: { role: "x" } }).success
    ).toBe(false);
    expect(
      StoryEntryUpsertSchema.safeParse({ kind: "power_level", entryKey: "s", name: "S", attributes: { parentKey: "a" } }).success
    ).toBe(true);
    expect(
      StoryEntryUpsertSchema.safeParse({ kind: "character", entryKey: "c", name: "C", attributes: { parentKey: "a" } }).success
    ).toBe(false);
    expect(StoryEntryUpsertSchema.safeParse({ kind: "vehicle", entryKey: "car", name: "รถ" }).success).toBe(false);
  });

  it("expectedVersion is PUT-style: omitted/null creates, a positive integer replaces", () => {
    const base = { kind: "character", entryKey: "c", name: "C" } as const;
    expect(StoryEntryUpsertSchema.safeParse({ ...base, expectedVersion: null }).success).toBe(true);
    expect(StoryEntryUpsertSchema.safeParse({ ...base, expectedVersion: 4 }).success).toBe(true);
    expect(StoryEntryUpsertSchema.safeParse({ ...base, expectedVersion: 0 }).success).toBe(false);
    expect(StoryEntryUpsertSchema.safeParse({ ...base, expectedVersion: -1 }).success).toBe(false);
    expect(StoryEntryUpsertSchema.safeParse({ ...base, expectedVersion: 1.5 }).success).toBe(false);
  });

  it("retiring is a status, names are required, and the free-form part stays bounded", () => {
    const base = { kind: "character", entryKey: "c", name: "C" } as const;
    expect(StoryEntryUpsertSchema.safeParse({ ...base, status: "retired" }).success).toBe(true);
    expect(StoryEntryUpsertSchema.safeParse({ ...base, status: "deleted" }).success).toBe(false);
    expect(StoryEntryUpsertSchema.safeParse({ ...base, name: "   " }).success).toBe(false);
    expect(StoryEntryUpsertSchema.safeParse({ ...base, name: "" }).success).toBe(false);
    const free = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`a${index}`, "v"]));
    expect(
      StoryEntryUpsertSchema.safeParse({ ...base, attributes: { attributes: free(STORY_ENTRY_FREE_ATTRIBUTE_MAX) } }).success
    ).toBe(true);
    expect(
      StoryEntryUpsertSchema.safeParse({ ...base, attributes: { attributes: free(STORY_ENTRY_FREE_ATTRIBUTE_MAX + 1) } }).success
    ).toBe(false);
    expect(
      StoryEntryUpsertSchema.safeParse({ ...base, attributes: { attributes: { ok: "x".repeat(500) } } }).success
    ).toBe(true);
    expect(
      StoryEntryUpsertSchema.safeParse({ ...base, attributes: { attributes: { ok: "x".repeat(501) } } }).success
    ).toBe(false);
    expect(
      StoryEntryUpsertSchema.safeParse({ ...base, attributes: { attributes: { "not a key": "v" } } }).success
    ).toBe(false);
    expect(StoryEntryUpsertSchema.safeParse({ ...base, entryKey: "not a key" }).success).toBe(false);
  });
});

describe("storyPayloadSha256 + sortJsonKeys", () => {
  it("is a 64-hex digest that ignores key order at every depth", () => {
    const left = storyPayloadSha256("scope", { b: [1, { d: 2, c: 3 }], a: "x" });
    const right = storyPayloadSha256("scope", { a: "x", b: [1, { c: 3, d: 2 }] });
    expect(left).toMatch(/^[a-f0-9]{64}$/);
    expect(left).toBe(right);
  });

  it("changes with the payload and with the scope", () => {
    const base = storyPayloadSha256("scope", { a: 1 });
    expect(storyPayloadSha256("scope", { a: 2 })).not.toBe(base);
    expect(storyPayloadSha256("other", { a: 1 })).not.toBe(base);
    // Array order IS meaningful.
    expect(storyPayloadSha256("scope", { a: [1, 2] })).not.toBe(storyPayloadSha256("scope", { a: [2, 1] }));
  });

  it("sortJsonKeys returns a sorted copy and passes primitives through", () => {
    const source = { b: { z: 1, y: [{ q: 1, p: 2 }] }, a: null, c: [3, 1] };
    expect(JSON.stringify(sortJsonKeys(source))).toBe(JSON.stringify({ a: null, b: { y: [{ p: 2, q: 1 }], z: 1 }, c: [3, 1] }));
    expect(sortJsonKeys("x")).toBe("x");
    expect(sortJsonKeys(7)).toBe(7);
  });
});

describe("story cursors", () => {
  const schema = z.object({ k: z.literal("character"), s: z.number().int(), i: z.number().int() }).strict();

  it("round-trip a cursor and reject everything else as null (never a thrown parse error)", () => {
    const cursor = encodeStoryCursor({ k: "character", s: 5, i: 9 });
    expect(decodeStoryCursor(schema, cursor)).toEqual({ k: "character", s: 5, i: 9 });
    for (const value of ["", "garbage", Buffer.from("[1]", "utf8").toString("base64url"), encodeStoryCursor({ k: "location", s: 1, i: 1 }), encodeStoryCursor({ k: "character", s: 1 })]) {
      expect(decodeStoryCursor(schema, value), value).toBeNull();
    }
  });
});
