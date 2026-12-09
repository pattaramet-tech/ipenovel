import { z } from "zod";
// IPE-PLUGIN-001E: the strict tool arguments of the editorial intelligence
// tools. Every compound payload is the SAME zod schema the workspace service
// validates with (re-exported through the two .service modules - the only
// workspace import path the isolation static test allows), and the JSON
// Schema advertised in tools/list is DERIVED from these schemas, so what the
// agent is told can never drift from what the server accepts.
import {
  NovelMemoryEntrySchema,
  STORY_ENTRY_LIST_MAX_LIMIT,
  STORY_MEMORY_MAX_DELTA,
  StoryEntryKindSchema,
  StoryEntryUpsertSchema,
  StoryKeySchema,
  StoryStandardsDocumentSchema,
  refineNovelMemoryDelta,
} from "../../workspace/storyContext.service";
import {
  EDITORIAL_REVIEW_IDEMPOTENCY_KEY_MAX,
  EDITORIAL_REVIEW_IDEMPOTENCY_KEY_MIN,
  EDITORIAL_REVIEW_STATUSES,
  REVIEW_ISSUE_LIST_MAX_LIMIT,
  ReviewCheckpointInputSchema,
  ReviewIssueInputSchema,
  ReviewIssueStatusUpdateFieldsSchema,
  hasIssueUpdateChange,
} from "../../workspace/editorialReview.service";

// ---------------------------------------------------------------------------
// Argument schemas
// ---------------------------------------------------------------------------

const positiveInt = z.number().int().positive();
const opaqueCursor = z.string().min(1).max(2048).describe("nextCursor returned by the previous page.");
const expectedVersion = positiveInt
  .nullable()
  .optional()
  .describe("Omit (or null) to create; pass the current version to update.");

export const PLUGIN_CHAPTER_PAGE_DEFAULT_LIMIT = 40;
export const PLUGIN_CHAPTER_PAGE_MAX_LIMIT = 200;
export const PLUGIN_CHAPTER_PAGE_DEFAULT_CHARS = 12_000;
export const PLUGIN_CHAPTER_PAGE_MIN_CHARS = 1_000;
export const PLUGIN_CHAPTER_PAGE_MAX_CHARS = 40_000;

export const ChapterReadArgsSchema = z
  .object({
    workspaceId: positiveInt,
    chapterId: positiveInt.describe(
      "chapterId from chapter.list / chapter.get. Every draft edit re-mints the chapter ids, so list the chapters again after a draft.edit."
    ),
    cursor: opaqueCursor.optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(PLUGIN_CHAPTER_PAGE_MAX_LIMIT)
      .optional()
      .describe(`Paragraphs per page (default ${PLUGIN_CHAPTER_PAGE_DEFAULT_LIMIT}).`),
    maxChars: z
      .number()
      .int()
      .min(PLUGIN_CHAPTER_PAGE_MIN_CHARS)
      .max(PLUGIN_CHAPTER_PAGE_MAX_CHARS)
      .optional()
      .describe(
        `Text per page (default ${PLUGIN_CHAPTER_PAGE_DEFAULT_CHARS}); a paragraph longer than the remaining budget is split and continues on the next page.`
      ),
  })
  .strict();
export type ChapterReadArgs = z.infer<typeof ChapterReadArgsSchema>;

export const ContinuityScanArgsSchema = z
  .object({
    workspaceId: positiveInt,
    novelId: positiveInt.optional().describe("novelId from novel.list. Scan every pack of this novel across pack boundaries, without reading the text."),
    packId: positiveInt.optional().describe("packId from pack.list. Scan this one pack with the text-based checkers."),
    cursor: opaqueCursor
      .optional()
      .describe(
        "Pack scope only: coverage.nextCursor of a pack too large for one call - it continues the same scan with the rest of the answer's findings or the next window. Repeat until coverage.nextCursor is null."
      ),
  })
  .strict()
  .refine(args => (args.novelId !== undefined) !== (args.packId !== undefined), {
    message: "Pass exactly one of novelId or packId.",
  })
  .refine(args => args.packId !== undefined || args.cursor === undefined, {
    message: "cursor needs packId: it continues the scan of one pack.",
  });
export type ContinuityScanArgs = z.infer<typeof ContinuityScanArgsSchema>;

const novelTarget = {
  workspaceId: positiveInt,
  novelId: positiveInt.describe("novelId from novel.list."),
};

export const StoryTargetArgsSchema = z
  .object(novelTarget)
  .strict();

export const StoryStandardsSetArgsSchema = z
  .object({
    ...novelTarget,
    document: StoryStandardsDocumentSchema.describe("The complete Story Standards document (it replaces the stored one)."),
    expectedVersion,
  })
  .strict();
export type StoryStandardsSetArgs = z.infer<typeof StoryStandardsSetArgsSchema>;

export const NovelMemorySetArgsSchema = z
  .object({
    ...novelTarget,
    upsert: z
      .array(NovelMemoryEntrySchema)
      .max(STORY_MEMORY_MAX_DELTA)
      .optional()
      .describe("Memory entries to create or replace, by key."),
    removeKeys: z.array(StoryKeySchema).max(STORY_MEMORY_MAX_DELTA).optional().describe("Memory keys to delete."),
    expectedVersion,
  })
  .strict()
  .superRefine(refineNovelMemoryDelta);
export type NovelMemorySetArgs = z.infer<typeof NovelMemorySetArgsSchema>;

export const StoryDataListArgsSchema = z
  .object({
    ...novelTarget,
    kind: StoryEntryKindSchema.optional(),
    status: z.enum(["active", "retired", "all"]).optional().describe("Default: active entries only."),
    cursor: opaqueCursor.optional(),
    limit: z.number().int().min(1).max(STORY_ENTRY_LIST_MAX_LIMIT).optional(),
  })
  .strict();
export type StoryDataListArgs = z.infer<typeof StoryDataListArgsSchema>;

export const StoryDataUpsertArgsSchema = z
  .object({
    ...novelTarget,
    entry: StoryEntryUpsertSchema.describe("The complete entry (it replaces the stored one)."),
  })
  .strict();
export type StoryDataUpsertArgs = z.infer<typeof StoryDataUpsertArgsSchema>;

export const IssueListArgsSchema = z
  .object({
    ...novelTarget,
    status: z
      .enum(["outstanding", ...EDITORIAL_REVIEW_STATUSES, "all"])
      .optional()
      .describe("Default: outstanding (open or accepted)."),
    packId: positiveInt.optional().describe("Only issues anchored to this episode pack."),
    cursor: opaqueCursor.optional(),
    limit: z.number().int().min(1).max(REVIEW_ISSUE_LIST_MAX_LIMIT).optional(),
  })
  .strict();
export type IssueListArgs = z.infer<typeof IssueListArgsSchema>;

export const IssueLogArgsSchema = z
  .object({
    ...novelTarget,
    issue: ReviewIssueInputSchema,
    idempotencyKey: z
      .string()
      .trim()
      .min(EDITORIAL_REVIEW_IDEMPOTENCY_KEY_MIN)
      .max(EDITORIAL_REVIEW_IDEMPOTENCY_KEY_MAX)
      .describe(
        "Your own unique key for this call (8-255 characters). Retrying with the same key and the same issue returns the same issue; the same key with a different issue is a CONFLICT."
      ),
  })
  .strict();
export type IssueLogArgs = z.infer<typeof IssueLogArgsSchema>;

export const IssueUpdateArgsSchema = ReviewIssueStatusUpdateFieldsSchema.extend({
  ...novelTarget,
  issueId: positiveInt,
  expectedVersion: positiveInt.describe("The issue's current version."),
}).superRefine((args, ctx) => {
  if (!hasIssueUpdateChange(args)) {
    ctx.addIssue({ code: "custom", message: "Change the status or the note." });
  }
});
export type IssueUpdateArgs = z.infer<typeof IssueUpdateArgsSchema>;

export const ReviewCheckpointGetArgsSchema = z
  .object({
    ...novelTarget,
    checkpointKey: StoryKeySchema.optional().describe("Default: the novel's shared checkpoint."),
  })
  .strict();
export type ReviewCheckpointGetArgs = z.infer<typeof ReviewCheckpointGetArgsSchema>;

export const ReviewCheckpointSetArgsSchema = ReviewCheckpointInputSchema.extend(novelTarget);
export type ReviewCheckpointSetArgs = z.infer<typeof ReviewCheckpointSetArgsSchema>;

// ---------------------------------------------------------------------------
// tools/list JSON Schema - derived from the schemas above
// ---------------------------------------------------------------------------

/**
 * zod's JSON Schema conversion of the INPUT shape, trimmed to the subset the
 * 001B-001D tools already advertise: no `$schema`, no `propertyNames`, and
 * plain integer bounds. Objects stay closed (additionalProperties: false).
 */
export function intelligenceJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return simplifyJsonSchema(generated) as Record<string, unknown>;
}

const JSON_INT_BOUND = 9007199254740991;

function simplifyJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(simplifyJsonSchema);
  if (!node || typeof node !== "object") return node;
  const source = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === "$schema" || key === "propertyNames") continue;
    out[key] = simplifyJsonSchema(value);
  }
  if (out.type === "integer") {
    if (out.exclusiveMinimum === 0) {
      delete out.exclusiveMinimum;
      out.minimum = 1;
    }
    if (out.maximum === JSON_INT_BOUND) delete out.maximum;
    if (out.minimum === -JSON_INT_BOUND) delete out.minimum;
  }
  return out;
}

/** Every 001E tool with its argument schema and advertised inputSchema, keyed by capability. */
export const INTELLIGENCE_TOOL_SCHEMAS = {
  "chapter.read": ChapterReadArgsSchema,
  "continuity.scan": ContinuityScanArgsSchema,
  "story_standards.get": StoryTargetArgsSchema,
  "story_standards.set": StoryStandardsSetArgsSchema,
  "novel_memory.get": StoryTargetArgsSchema,
  "novel_memory.set": NovelMemorySetArgsSchema,
  "story_data.list": StoryDataListArgsSchema,
  "story_data.upsert": StoryDataUpsertArgsSchema,
  "issue.list": IssueListArgsSchema,
  "issue.log": IssueLogArgsSchema,
  "issue.update": IssueUpdateArgsSchema,
  "review_checkpoint.get": ReviewCheckpointGetArgsSchema,
  "review_checkpoint.set": ReviewCheckpointSetArgsSchema,
} as const satisfies Record<string, z.ZodType>;

export type IntelligenceCapability = keyof typeof INTELLIGENCE_TOOL_SCHEMAS;

// ---------------------------------------------------------------------------
// chapter.read - cursor + page assembly (pure)
// ---------------------------------------------------------------------------

/**
 * The opaque page cursor: bound to the draft it was issued for (a draft
 * edited between two pages makes the rest of the cursor stale), the paragraph
 * it stops after, and - when a paragraph was split by the character budget -
 * the character offset inside that paragraph.
 */
const ChapterReadCursorSchema = z
  .object({
    v: z.literal(1),
    d: z.number().int().positive(),
    o: z.number().int().nonnegative(),
    c: z.number().int().nonnegative(),
  })
  .strict();
type ChapterReadCursor = z.infer<typeof ChapterReadCursorSchema>;

/** null when the string is not a cursor this server issued. */
export function decodeChapterReadCursor(value: string): ChapterReadCursor | null {
  try {
    const parsed = ChapterReadCursorSchema.safeParse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8"))
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function encodeChapterReadCursor(cursor: ChapterReadCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/**
 * The opaque continuity-scan cursor: bound to the draft the pack's windows
 * were cut for (a draft edited between two windows moves the chapters, so
 * the rest of the chain is stale), the window it continues with, and - when
 * an answer holds more findings than one page - where that page starts and
 * the list of findings it was cut from (`t`: the scan runs again for every
 * page, and refuses a page for a list it no longer produces).
 */
const ContinuityScanCursorSchema = z
  .object({
    v: z.literal(1),
    d: z.number().int().positive(),
    w: z.number().int().nonnegative(),
    o: z.number().int().positive().optional(),
    t: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  })
  .strict()
  .refine(cursor => (cursor.o === undefined) === (cursor.t === undefined), {
    message: "a findings page (o) goes together with the list it was cut from (t).",
  });
export type ContinuityScanCursor = z.infer<typeof ContinuityScanCursorSchema>;

/** null when the string is not a cursor this server issued. */
export function decodeContinuityScanCursor(value: string): ContinuityScanCursor | null {
  try {
    const parsed = ContinuityScanCursorSchema.safeParse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8"))
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function encodeContinuityScanCursor(cursor: ContinuityScanCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export type PluginChapterHeader = {
  packId: number;
  chapterId: number;
  draftId: number;
  version: number;
  draftSha256: string;
  sourceTabId: string;
  tabOrder: number;
  title: string;
  chapterNumber: string | null;
  chapterTitle: string | null;
  structuralSha256: string;
  paragraphCount: number;
  characterCount: number;
};

export type PluginChapterParagraph = {
  paragraphKey: string;
  paragraphFingerprint: string;
  paragraphOrder: number;
  text: string;
};

export type PluginChapterPage = {
  workspaceId: number;
  packId: number;
  chapterId: number;
  draftId: number;
  version: number;
  draftSha256: string;
  chapter: {
    sourceTabId: string;
    tabOrder: number;
    title: string;
    chapterNumber: string | null;
    chapterTitle: string | null;
    structuralSha256: string;
    paragraphCount: number;
    characterCount: number;
  };
  paragraphs: Array<PluginChapterParagraph & { truncated: boolean }>;
  page: {
    limit: number;
    maxChars: number;
    returned: number;
    nextCursor: string | null;
    hasMore: boolean;
  };
};

export type ChapterPagePosition = {
  /** Paragraph rows are fetched with paragraphOrder strictly greater than this. */
  afterParagraphOrder: number;
  /** The paragraph a split cursor continues inside, if any. */
  continueParagraphOrder: number | null;
  charOffset: number;
};

/**
 * Where the page query must start for a cursor: strictly after the cursor's
 * paragraph, or from that paragraph itself when it was split by the
 * character budget (so the remainder can be read from charOffset).
 */
export function chapterPagePosition(cursor: ChapterReadCursor | null): ChapterPagePosition {
  if (cursor && cursor.c > 0) {
    return { afterParagraphOrder: cursor.o - 1, continueParagraphOrder: cursor.o, charOffset: cursor.c };
  }
  return { afterParagraphOrder: cursor ? cursor.o : 0, continueParagraphOrder: null, charOffset: 0 };
}

/**
 * Cuts one page out of the paragraph rows fetched for it (at most `limit + 1`
 * rows, already starting at the page position). The character budget is a
 * hard ceiling for the whole page, so a single huge paragraph is split and
 * the remainder is fetched by the next cursor.
 */
export function assembleChapterPage(input: {
  workspaceId: number;
  header: PluginChapterHeader;
  rows: PluginChapterParagraph[];
  position: ChapterPagePosition;
  limit: number;
  maxChars: number;
}): PluginChapterPage {
  const { workspaceId, header, rows, position, limit, maxChars } = input;
  const paragraphs: PluginChapterPage["paragraphs"] = [];
  let budget = maxChars;
  let next: ChapterReadCursor | null = null;
  let hasMore = false;

  for (const row of rows) {
    if (paragraphs.length >= limit) {
      hasMore = true;
      break;
    }
    const offset =
      row.paragraphOrder === position.continueParagraphOrder ? position.charOffset : 0;
    const remaining = row.text.slice(Math.min(offset, row.text.length));
    if (remaining.length > budget) {
      const piece = remaining.slice(0, budget);
      paragraphs.push({
        paragraphKey: row.paragraphKey,
        paragraphFingerprint: row.paragraphFingerprint,
        paragraphOrder: row.paragraphOrder,
        text: piece,
        truncated: true,
      });
      next = { v: 1, d: header.draftId, o: row.paragraphOrder, c: offset + piece.length };
      hasMore = true;
      break;
    }
    paragraphs.push({
      paragraphKey: row.paragraphKey,
      paragraphFingerprint: row.paragraphFingerprint,
      paragraphOrder: row.paragraphOrder,
      text: remaining,
      truncated: false,
    });
    budget -= remaining.length;
    next = { v: 1, d: header.draftId, o: row.paragraphOrder, c: 0 };
    if (budget <= 0) break;
  }

  if (next && !hasMore) {
    // Nothing was split: there is another page only if rows were left over.
    const consumed = paragraphs.length;
    hasMore = rows.length > consumed;
  }

  return {
    workspaceId,
    packId: header.packId,
    chapterId: header.chapterId,
    draftId: header.draftId,
    version: header.version,
    draftSha256: header.draftSha256,
    chapter: {
      sourceTabId: header.sourceTabId,
      tabOrder: header.tabOrder,
      title: header.title,
      chapterNumber: header.chapterNumber,
      chapterTitle: header.chapterTitle,
      structuralSha256: header.structuralSha256,
      paragraphCount: header.paragraphCount,
      characterCount: header.characterCount,
    },
    paragraphs,
    page: {
      limit,
      maxChars,
      returned: paragraphs.length,
      nextCursor: hasMore && next ? encodeChapterReadCursor(next) : null,
      hasMore,
    },
  };
}
