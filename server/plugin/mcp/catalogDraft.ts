import { createHash } from "node:crypto";
import { z } from "zod";
import { intelligenceJsonSchema } from "./intelligence";

// IPE-PLUGIN-002C: the strict tool arguments of the five Catalog Draft
// Management write tools, their limits and the idempotency fingerprint.
// Nothing here reads a database: the write module (catalogDraftWrite.ts)
// proves access, replays or refuses, and then mutates inside one transaction.
// As with the earlier tools the JSON Schema advertised in tools/list is
// DERIVED from the zod arguments.

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** A novel title and an episode title, in code units - the column limit of both. */
export const PLUGIN_CATALOG_DRAFT_TITLE_MAX_CHARS = 500;
export const PLUGIN_CATALOG_DRAFT_DESCRIPTION_MAX_CHARS = 5_000;
/** One episode's text, in UTF-16 code units. */
export const PLUGIN_CATALOG_DRAFT_CONTENT_MAX_CHARS = 100_000;
/** A batch is one transaction - all of its episodes or none - so it is bounded. */
export const PLUGIN_CATALOG_DRAFT_BATCH_MAX_EPISODES = 20;
export const PLUGIN_CATALOG_DRAFT_BATCH_MAX_TOTAL_CHARS = 1_000_000;
export const PLUGIN_CATALOG_DRAFT_IDEMPOTENCY_KEY_MIN_CHARS = 8;
export const PLUGIN_CATALOG_DRAFT_IDEMPOTENCY_KEY_MAX_CHARS = 255;
/**
 * Categories of one novel. The reader's catalog search takes at most eight
 * category ids in one filter (server/services/novelSearchCatalog.ts); no novel
 * needs more to be found by every category it belongs to.
 */
export const PLUGIN_CATALOG_DRAFT_MAX_CATEGORIES = 8;
/** novels.author is a varchar(255). */
export const PLUGIN_CATALOG_DRAFT_AUTHOR_NAME_MAX_CHARS = 255;

// ---------------------------------------------------------------------------
// Argument schemas
// ---------------------------------------------------------------------------

const positiveInt = z.number().int().positive();

const novelId = positiveInt.describe("The novel: novelId from catalog.novel.list / catalog.novel.get.");

const title = z.string().trim().min(1).max(PLUGIN_CATALOG_DRAFT_TITLE_MAX_CHARS);

const storyStatus = z.enum(["ongoing", "finished"]).describe('Whether the story is "ongoing" or "finished".');

/**
 * One idempotency key names ONE write. Retrying a call with the same key and
 * the same arguments returns the first answer instead of writing again; the
 * same key with different arguments is a conflict. Letters, digits and
 * . _ : - only, and upper / lower case are the same key.
 */
const idempotencyKey = z
  .string()
  .min(PLUGIN_CATALOG_DRAFT_IDEMPOTENCY_KEY_MIN_CHARS)
  .max(PLUGIN_CATALOG_DRAFT_IDEMPOTENCY_KEY_MAX_CHARS)
  .regex(/^[A-Za-z0-9._:-]+$/)
  .describe(
    "Your own key for this one write, at least 8 characters (letters, digits, . _ : -). " +
      "A retry with the same key and the same arguments returns the first answer instead of writing again; " +
      "the same key with different arguments is a conflict. Use a new key for a new write."
  );

/**
 * The same key rule for every plugin write that records itself in the write
 * ledger (IPE-PLUGIN-002D: the workspace binding writes) - one definition of
 * what a key may look like and what it promises.
 */
export const PLUGIN_WRITE_IDEMPOTENCY_KEY_SCHEMA = idempotencyKey;

const expectedRevision = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .describe(
    "The revision you last read for this row: revision of catalog.novel.get, editorRevision of " +
      "catalog.episode.get, or the revision a write returned. The write is refused if the row changed since."
  );

const episodeNumber = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe("The episode number as the catalog stores it (a plain number for a new episode). Unique inside the novel.");
const description = z
  .string()
  .trim()
  .max(PLUGIN_CATALOG_DRAFT_DESCRIPTION_MAX_CHARS)
  .optional()
  .describe("The episode's blurb. An empty string clears it.");
const content = z
  .string()
  .max(PLUGIN_CATALOG_DRAFT_CONTENT_MAX_CHARS)
  .describe(`The episode text, at most ${PLUGIN_CATALOG_DRAFT_CONTENT_MAX_CHARS} code units.`);
const contentFormat = z.enum(["plain_text", "markdown", "html"]).optional().describe('Default "plain_text".');
const isFree = z.boolean().optional().describe("Whether readers get the episode without paying. Default true.");
const price = z
  .string()
  .trim()
  .regex(/^\d{1,8}(\.\d{1,2})?$/)
  .optional()
  .describe('Price as a decimal string, e.g. "45.00". Must be above 0 when isFree is false.');
const sortOrder = positiveInt.optional().describe("Position in the novel's table of contents; lower comes first.");

/**
 * The novel's WHOLE set of categories. The list is the complete desired set:
 * on create it is what the novel gets, on update it replaces what the novel
 * had (an empty list removes every category). Duplicates are dropped and the
 * order is irrelevant - [2, 1] and [1, 2] are the same argument, so they are
 * one idempotent request.
 */
const categoryIds = z
  .array(positiveInt.describe("A category id from catalog.category.list."))
  .max(PLUGIN_CATALOG_DRAFT_MAX_CATEGORIES)
  .transform(ids => Array.from(new Set(ids)).sort((a, b) => a - b))
  .optional()
  .describe(
    `The novel's whole set of categories, at most ${PLUGIN_CATALOG_DRAFT_MAX_CATEGORIES} ids from catalog.category.list. ` +
      "On create they are the novel's categories (default none); on update they REPLACE the current set (an empty list clears them). " +
      "Omit the field to leave the categories as they are."
  );

/**
 * The author name shown on the novel (novels.author) - a byline, never an
 * owner. The website's rule is kept: an author's novels always carry the
 * author name of the account, which an administrator sets through the author
 * profile; only an administrator may write a byline of their own choosing.
 */
const authorName = z
  .string()
  .trim()
  .min(1)
  .max(PLUGIN_CATALOG_DRAFT_AUTHOR_NAME_MAX_CHARS)
  .optional()
  .describe(
    "The author name shown on the novel (its byline). Administrators only: an author's novels always carry the author name " +
      "of the account. It never changes who owns the novel. On create the default is the author name of the calling account."
  );

export const CatalogNovelCreateArgsSchema = z
  .object({
    title: title.describe("Title of the new novel."),
    description: description.describe("The novel's blurb or synopsis."),
    storyStatus: storyStatus.optional().describe('Default "ongoing" for a new novel.'),
    categoryIds,
    authorName,
    idempotencyKey,
  })
  .strict();
export type CatalogNovelCreateArgs = z.infer<typeof CatalogNovelCreateArgsSchema>;

export const CatalogNovelUpdateArgsSchema = z
  .object({
    novelId,
    expectedRevision,
    title: title.optional().describe("New title. The novel's slug follows the title."),
    description: description.describe("New blurb or synopsis. An empty string clears it."),
    storyStatus: storyStatus.optional(),
    categoryIds,
    authorName,
    idempotencyKey,
  })
  .strict();
export type CatalogNovelUpdateArgs = z.infer<typeof CatalogNovelUpdateArgsSchema>;

/** One new draft episode. Every batch item has this shape too. */
export const CatalogEpisodeDraftFieldsSchema = z
  .object({
    episodeNumber,
    title: title.describe("The episode's title."),
    description,
    content: content.optional(),
    contentFormat,
    isFree,
    price,
    sortOrder,
  })
  .strict();
export type CatalogEpisodeDraftFields = z.infer<typeof CatalogEpisodeDraftFieldsSchema>;

export const CatalogEpisodeCreateArgsSchema = CatalogEpisodeDraftFieldsSchema.extend({ novelId, idempotencyKey }).strict();
export type CatalogEpisodeCreateArgs = z.infer<typeof CatalogEpisodeCreateArgsSchema>;

export const CatalogEpisodeUpdateArgsSchema = z
  .object({
    episodeId: positiveInt.describe("The episode: episodeId from catalog.episode.list / catalog.episode.get."),
    expectedRevision,
    episodeNumber: episodeNumber.optional(),
    title: title.optional().describe("New title."),
    description,
    content: content.optional(),
    contentFormat,
    isFree,
    price,
    sortOrder,
    idempotencyKey,
  })
  .strict();
export type CatalogEpisodeUpdateArgs = z.infer<typeof CatalogEpisodeUpdateArgsSchema>;

export const CatalogEpisodeBatchCreateArgsSchema = z
  .object({
    novelId,
    episodes: z
      .array(CatalogEpisodeDraftFieldsSchema)
      .min(1)
      .max(PLUGIN_CATALOG_DRAFT_BATCH_MAX_EPISODES)
      .describe(`New draft episodes, at most ${PLUGIN_CATALOG_DRAFT_BATCH_MAX_EPISODES}. All of them are written or none.`),
    idempotencyKey,
  })
  .strict();
export type CatalogEpisodeBatchCreateArgs = z.infer<typeof CatalogEpisodeBatchCreateArgsSchema>;

export const CATALOG_DRAFT_TOOL_SCHEMAS = {
  "catalog.novel.create_draft": CatalogNovelCreateArgsSchema,
  "catalog.novel.update_draft": CatalogNovelUpdateArgsSchema,
  "catalog.episode.create_draft": CatalogEpisodeCreateArgsSchema,
  "catalog.episode.update_draft": CatalogEpisodeUpdateArgsSchema,
  "catalog.episode.batch_create_drafts": CatalogEpisodeBatchCreateArgsSchema,
} as const satisfies Record<string, z.ZodType>;

export type CatalogDraftCapability = keyof typeof CATALOG_DRAFT_TOOL_SCHEMAS;

/** tools/list inputSchema of the 002C tools - the same derivation as the earlier tools. */
export const CATALOG_DRAFT_TOOL_JSON_SCHEMAS = Object.fromEntries(
  Object.entries(CATALOG_DRAFT_TOOL_SCHEMAS).map(([capability, schema]) => [
    capability,
    intelligenceJsonSchema(schema),
  ])
) as Record<CatalogDraftCapability, Record<string, unknown>>;

// ---------------------------------------------------------------------------
// Idempotency fingerprint
// ---------------------------------------------------------------------------

/** JSON with object keys sorted, so equal arguments always serialize the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** sha256 of a write's parsed arguments, without the idempotency key itself. */
export function catalogDraftPayloadSha256(args: Record<string, unknown>): string {
  const { idempotencyKey: _key, ...payload } = args;
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

/**
 * The form a key is stored and compared in. Case does not make a second key:
 * the comparison would follow the column's collation otherwise, which is not
 * the same on every supported engine.
 */
export function catalogDraftIdempotencyKeyForm(key: string): string {
  return key.toLowerCase();
}

/** The price the catalog stores for a free episode. */
export const PLUGIN_CATALOG_DRAFT_FREE_PRICE = "0.00";

/** Total text of a batch, in UTF-16 code units. */
export function catalogDraftBatchTotalChars(episodes: ReadonlyArray<{ content?: string }>): number {
  return episodes.reduce((total, episode) => total + (episode.content?.length ?? 0), 0);
}
