import { createHash } from "node:crypto";
import { z } from "zod";

// IPE-PLUGIN-001E story context domain - the pure contracts for the
// per-novel editorial knowledge the plugin MCP tools read and write: Story
// Standards (how the novel must be written), Novel Memory (what the review
// agent has established so far) and the typed story data (characters,
// locations, power levels, timeline events).
//
// No DB and no service imports: the workspace service parses every write
// with these schemas before it touches the database, and server/plugin
// reuses the SAME schemas for its strict tool arguments (re-exported through
// storyContext.service - the one workspace import path the plugin isolation
// test allows), so the wire shape has exactly one definition.

export const STORY_CONTEXT_VERSION = "workspace-story-context-v1" as const;

/** Stable client-supplied key: letters/digits first, then `. _ : -`. */
export const STORY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export const STORY_STANDARDS_MAX_RULES = 100;
export const STORY_STANDARDS_MAX_TERMS = 100;
export const STORY_MEMORY_MAX_ENTRIES = 200;
export const STORY_MEMORY_ENTRY_MAX_CHARS = 20_000;
/** One memory update may touch at most this many keys (upsert + remove). */
export const STORY_MEMORY_MAX_DELTA = 50;
export const STORY_ENTRY_FREE_ATTRIBUTE_MAX = 30;

export const StoryKeySchema = z
  .string()
  .regex(STORY_KEY_PATTERN, "Key must match [A-Za-z0-9][A-Za-z0-9._:-]{0,99}.")
  .describe("Stable key: a letter or digit first, then letters, digits, . _ : - (max 100 characters).");
const keySchema = StoryKeySchema;

/** An optional text field where a blank string means "not set". */
function optionalText(max: number) {
  return z.preprocess(
    value => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().max(max).optional()
  );
}

function sha256(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Sorts object keys at every depth so a payload hash never depends on key order. */
export function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, sortJsonKeys(entry)])
    );
  }
  return value;
}

export function storyPayloadSha256(scope: string, payload: unknown): string {
  return sha256(
    JSON.stringify({ version: STORY_CONTEXT_VERSION, scope, payload: sortJsonKeys(payload) })
  );
}

/**
 * Opaque keyset cursors for the paginated reads. A cursor is only ever
 * accepted back when it decodes AND matches the given schema - anything else
 * is treated as "no cursor supplied" by the caller (never a thrown parse
 * error on a client-supplied string).
 */
export function encodeStoryCursor(cursor: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeStoryCursor<T>(schema: z.ZodType<T>, value: string): T | null {
  try {
    const parsed = schema.safeParse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8"))
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Story Standards
// ---------------------------------------------------------------------------

export const STORY_STANDARD_SEVERITIES = ["info", "warning", "error"] as const;
export type StoryStandardSeverity = (typeof STORY_STANDARD_SEVERITIES)[number];

export const StoryStandardsTerminologySchema = z
  .object({
    preferred: z.string().trim().min(1).max(100),
    avoid: z.array(z.string().trim().min(1).max(100)).max(10).default([]),
    note: optionalText(300),
  })
  .strict();
export type StoryStandardsTerminology = z.infer<typeof StoryStandardsTerminologySchema>;

export const StoryStandardRuleSchema = z
  .object({
    /** Stable identity an Editorial Issue references through standardRuleId. */
    ruleId: keySchema,
    category: z.string().trim().min(1).max(60),
    statement: z.string().trim().min(1).max(1000),
    severity: z.enum(STORY_STANDARD_SEVERITIES).default("warning"),
  })
  .strict();
export type StoryStandardRule = z.infer<typeof StoryStandardRuleSchema>;

export const StoryStandardsDocumentSchema = z
  .object({
    summary: optionalText(4000),
    language: optionalText(200),
    pointOfView: optionalText(200),
    tense: optionalText(100),
    tone: optionalText(500),
    namingConventions: optionalText(2000),
    formattingRules: optionalText(2000),
    prohibitedContent: optionalText(2000),
    terminology: z.array(StoryStandardsTerminologySchema).max(STORY_STANDARDS_MAX_TERMS).default([]),
    rules: z.array(StoryStandardRuleSchema).max(STORY_STANDARDS_MAX_RULES).default([]),
  })
  .strict()
  .superRefine((document, ctx) => {
    const seen = new Set<string>();
    document.rules.forEach((rule, index) => {
      if (seen.has(rule.ruleId)) {
        ctx.addIssue({
          code: "custom",
          path: ["rules", index, "ruleId"],
          message: `ruleId "${rule.ruleId}" is used by more than one rule.`,
        });
      }
      seen.add(rule.ruleId);
    });
    const hasText = [
      document.summary,
      document.language,
      document.pointOfView,
      document.tense,
      document.tone,
      document.namingConventions,
      document.formattingRules,
      document.prohibitedContent,
    ].some(text => typeof text === "string" && text.trim().length > 0);
    if (!hasText && document.terminology.length === 0 && document.rules.length === 0) {
      ctx.addIssue({ code: "custom", message: "Story Standards must contain at least one field." });
    }
  });
export type StoryStandardsDocument = z.infer<typeof StoryStandardsDocumentSchema>;

// ---------------------------------------------------------------------------
// Novel Memory - one document of keyed entries. `set` is a delta (upsert by
// key + removeKeys) so a review agent only sends what changed, while the
// document-level version guards against two writers interleaving.
// ---------------------------------------------------------------------------

export const NovelMemoryEntrySchema = z
  .object({
    key: keySchema,
    content: z
      .string()
      .max(STORY_MEMORY_ENTRY_MAX_CHARS)
      .describe("Plain text or markdown the review agent wants to remember under this key."),
  })
  .strict();
export type NovelMemoryEntry = z.infer<typeof NovelMemoryEntrySchema>;

export const NovelMemoryDocumentSchema = z
  .object({
    entries: z.array(NovelMemoryEntrySchema).max(STORY_MEMORY_MAX_ENTRIES),
  })
  .strict()
  .superRefine((document, ctx) => {
    const seen = new Set<string>();
    document.entries.forEach((entry, index) => {
      if (seen.has(entry.key)) {
        ctx.addIssue({
          code: "custom",
          path: ["entries", index, "key"],
          message: `Memory key "${entry.key}" appears more than once.`,
        });
      }
      seen.add(entry.key);
    });
  });
export type NovelMemoryDocument = z.infer<typeof NovelMemoryDocumentSchema>;

export const EMPTY_NOVEL_MEMORY_DOCUMENT: NovelMemoryDocument = { entries: [] };

/**
 * The rules every memory delta must satisfy - shared by the stored-document
 * delta and the plugin's tool arguments, so both reject the same payloads at
 * the edge (before any database access).
 */
export function refineNovelMemoryDelta(
  delta: { upsert?: readonly NovelMemoryEntry[]; removeKeys?: readonly string[] },
  ctx: z.RefinementCtx
): void {
  const upsert = delta.upsert ?? [];
  const removeKeys = delta.removeKeys ?? [];
  if (upsert.length === 0 && removeKeys.length === 0) {
    ctx.addIssue({ code: "custom", message: "A memory update must upsert or remove at least one key." });
  }
  const seen = new Set<string>();
  upsert.forEach((entry, index) => {
    if (seen.has(entry.key)) {
      ctx.addIssue({
        code: "custom",
        path: ["upsert", index, "key"],
        message: `Memory key "${entry.key}" is upserted more than once.`,
      });
    }
    seen.add(entry.key);
  });
}

export const NovelMemoryDeltaSchema = z
  .object({
    upsert: z.array(NovelMemoryEntrySchema).max(STORY_MEMORY_MAX_DELTA).default([]),
    removeKeys: z.array(keySchema).max(STORY_MEMORY_MAX_DELTA).default([]),
  })
  .strict()
  .superRefine(refineNovelMemoryDelta);
export type NovelMemoryDelta = z.infer<typeof NovelMemoryDeltaSchema>;

/**
 * Applies a delta to a memory document. Existing keys keep their position,
 * new keys are appended. Returns `ok: false` (with a fixed reason) when the
 * result would exceed the entry limit - the caller maps that to an invalid
 * outcome and nothing is persisted.
 */
export function applyNovelMemoryDelta(
  current: NovelMemoryDocument,
  delta: NovelMemoryDelta
):
  | { ok: true; document: NovelMemoryDocument; changed: boolean }
  | { ok: false; reason: "STORY_MEMORY_LIMIT" } {
  const entries = new Map(current.entries.map(entry => [entry.key, entry.content] as const));
  for (const key of delta.removeKeys) entries.delete(key);
  for (const entry of delta.upsert) entries.set(entry.key, entry.content);
  if (entries.size > STORY_MEMORY_MAX_ENTRIES) return { ok: false, reason: "STORY_MEMORY_LIMIT" };
  const document: NovelMemoryDocument = {
    entries: Array.from(entries, ([key, content]) => ({ key, content })),
  };
  return {
    ok: true,
    document,
    changed: JSON.stringify(document) !== JSON.stringify(current),
  };
}

/** Compact per-key index returned by writes so a response never echoes the memory. */
export function novelMemoryIndex(document: NovelMemoryDocument) {
  return document.entries.map(entry => ({
    key: entry.key,
    characters: entry.content.length,
  }));
}

// ---------------------------------------------------------------------------
// Story data entries - characters / locations / power levels / timeline
// ---------------------------------------------------------------------------

export const STORY_ENTRY_KINDS = [
  "character",
  "location",
  "power_level",
  "timeline_event",
] as const;
export type StoryEntryKind = (typeof STORY_ENTRY_KINDS)[number];
export const StoryEntryKindSchema = z.enum(STORY_ENTRY_KINDS);

export const STORY_ENTRY_STATUSES = ["active", "retired"] as const;
export type StoryEntryStatus = (typeof STORY_ENTRY_STATUSES)[number];

/** Free-form string attributes - bounded so a record can never be a data dump. */
const freeAttributes = z
  .record(keySchema, z.string().max(500))
  .refine(
    record => Object.keys(record).length <= STORY_ENTRY_FREE_ATTRIBUTE_MAX,
    `At most ${STORY_ENTRY_FREE_ATTRIBUTE_MAX} free attributes are allowed.`
  );

export const CharacterAttributesSchema = z
  .object({
    aliases: z.array(z.string().trim().min(1).max(100)).max(10).default([]),
    role: optionalText(200),
    affiliation: optionalText(200),
    /** entryKey of a power_level entry. */
    powerLevelKey: optionalText(100),
    status: optionalText(200),
    firstAppearanceChapter: optionalText(100),
    attributes: freeAttributes.default({}),
  })
  .strict();
export const LocationAttributesSchema = z
  .object({
    locationType: optionalText(100),
    region: optionalText(200),
    affiliation: optionalText(200),
    firstAppearanceChapter: optionalText(100),
    attributes: freeAttributes.default({}),
  })
  .strict();
export const PowerLevelAttributesSchema = z
  .object({
    description: optionalText(1000),
    /** entryKey of the power level this one ranks directly above. */
    parentKey: optionalText(100),
    attributes: freeAttributes.default({}),
  })
  .strict();
export const TimelineEventAttributesSchema = z
  .object({
    chapterNumber: optionalText(100),
    /** entryKeys of character entries taking part in the event. */
    characterKeys: z.array(keySchema).max(20).default([]),
    /** entryKey of the location entry where the event happens. */
    locationKey: optionalText(100),
    outcome: optionalText(500),
    attributes: freeAttributes.default({}),
  })
  .strict();

const storyEntryBase = {
  entryKey: keySchema,
  name: z.string().trim().min(1).max(255),
  summary: optionalText(2000).nullable().optional().describe("Short description of the entry."),
  /** Power rank (ascending, 1 = lowest) or chronological order of a timeline event. */
  sortOrder: z
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .nullable()
    .optional()
    .describe("Power rank (1 = lowest) for power_level, chronological order for timeline_event."),
  status: z.enum(STORY_ENTRY_STATUSES).default("active"),
  sourceChapterNumber: optionalText(100)
    .nullable()
    .optional()
    .describe("Chapter number where this was first established in the text."),
  /**
   * Optimistic concurrency, PUT-style: omitted/null = the entry must NOT
   * exist yet (create); a number = the entry must exist at exactly that
   * version (update).
   */
  expectedVersion: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .describe("Omit to create a new entry; pass the current version to replace an existing one."),
};

export const StoryEntryUpsertSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("character"), ...storyEntryBase, attributes: CharacterAttributesSchema.default({ aliases: [], attributes: {} }) })
    .strict(),
  z
    .object({ kind: z.literal("location"), ...storyEntryBase, attributes: LocationAttributesSchema.default({ attributes: {} }) })
    .strict(),
  z
    .object({ kind: z.literal("power_level"), ...storyEntryBase, attributes: PowerLevelAttributesSchema.default({ attributes: {} }) })
    .strict(),
  z
    .object({
      kind: z.literal("timeline_event"),
      ...storyEntryBase,
      attributes: TimelineEventAttributesSchema.default({ characterKeys: [], attributes: {} }),
    })
    .strict(),
]);
export type StoryEntryUpsert = z.infer<typeof StoryEntryUpsertSchema>;

/** The persisted shape every tool returns for one story data entry. */
export type StoryEntryRecord = {
  entryId: number;
  kind: StoryEntryKind;
  entryKey: string;
  name: string;
  summary: string | null;
  sortOrder: number | null;
  status: StoryEntryStatus;
  sourceChapterNumber: string | null;
  attributes: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
};
