import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { workspaceNovelStoryDocuments, workspaceNovelStoryEntries } from "../../drizzle/schema";
import { getDb } from "../db";
import type { EditorialAccessPolicy } from "./editorialAccess.service";
import { lockActiveNovelBinding, requireBoundWorkspaceNovel } from "./novelBindingAccess.service";
import {
  EMPTY_NOVEL_MEMORY_DOCUMENT,
  NovelMemoryDeltaSchema,
  NovelMemoryDocumentSchema,
  StoryEntryKindSchema,
  StoryEntryUpsertSchema,
  StoryStandardsDocumentSchema,
  applyNovelMemoryDelta,
  decodeStoryCursor,
  encodeStoryCursor,
  novelMemoryIndex,
  sortJsonKeys,
  type NovelMemoryDocument,
  type StoryEntryKind,
  type StoryEntryRecord,
  type StoryEntryStatus,
} from "./storyContext.domain";

// IPE-PLUGIN-001E story context service - Story Standards, Novel Memory and
// story data (characters / locations / power levels / timeline events) for
// one workspace-bound novel.
//
// Mirrors the 001D editorial services: the tenant proof is the first thing
// every function does (requireBoundWorkspaceNovel - platform admin on the
// workspace_route policy, effective member role on a plugin policy, then an
// ACTIVE binding), every write runs under the per-novel binding lock, and
// nothing here trusts its caller to have validated anything - inputs are
// parsed with the domain schemas before the database is touched.

// The SAME schemas define the plugin's strict tool arguments (the plugin may
// only import this module from server/workspace).
export {
  NovelMemoryDeltaSchema,
  NovelMemoryEntrySchema,
  STORY_ENTRY_KINDS,
  STORY_MEMORY_MAX_DELTA,
  StoryEntryKindSchema,
  StoryEntryUpsertSchema,
  StoryKeySchema,
  StoryStandardsDocumentSchema,
  refineNovelMemoryDelta,
} from "./storyContext.domain";

export type StoryDocumentKind = "standards" | "memory";

export class WorkspaceStoryContextError extends Error {
  constructor(
    readonly code:
      | "DATABASE_UNAVAILABLE"
      | "STORY_DOCUMENT_INVALID"
      | "STORY_DOCUMENT_CONFLICT"
      | "STORY_MEMORY_LIMIT"
      | "STORY_ENTRY_INVALID"
      | "STORY_ENTRY_CONFLICT"
      | "STORY_ENTRY_LIMIT",
    message: string
  ) {
    super(message);
    this.name = "WorkspaceStoryContextError";
  }
}

export const STORY_ENTRIES_MAX_PER_NOVEL = 500;
export const STORY_ENTRY_LIST_DEFAULT_LIMIT = 50;
export const STORY_ENTRY_LIST_MAX_LIMIT = 200;

/** sortOrder is bounded to <= 1_000_000, so unsorted entries sort after every ranked one. */
const UNSORTED_KEY = 1_000_001;

type StoryContextTarget = {
  actorUserId: number;
  workspaceId: number;
  novelId: number;
  /** IPE-PLUGIN-001E: set by server/plugin wiring only - never client input. */
  accessPolicy?: EditorialAccessPolicy;
};

async function database() {
  const db = await getDb();
  if (!db) {
    throw new WorkspaceStoryContextError(
      "DATABASE_UNAVAILABLE",
      "Story context database is unavailable."
    );
  }
  return db;
}

function parseWith<T>(
  schema: z.ZodType<T>,
  value: unknown,
  code: "STORY_DOCUMENT_INVALID" | "STORY_ENTRY_INVALID",
  what: string
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    // The detail stays in the server-side error message only - the plugin
    // answers tool callers with a fixed text, never this string.
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new WorkspaceStoryContextError(code, `${what} failed validation: ${where}${issue?.message ?? ""}`);
  }
  return parsed.data;
}

function affectedRowCount(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

// ---------------------------------------------------------------------------
// Story Standards + Novel Memory (workspaceNovelStoryDocuments)
// ---------------------------------------------------------------------------

export async function getStoryDocument(input: StoryContextTarget & {
  docKind: StoryDocumentKind;
}): Promise<{
  workspaceId: number;
  novelId: number;
  docKind: StoryDocumentKind;
  /** null while the document has never been written. */
  version: number | null;
  document: unknown | null;
  updatedAt: string | null;
}> {
  const db = await database();
  const bindingId = await requireBoundWorkspaceNovel(db, input);
  const [row] = await db
    .select()
    .from(workspaceNovelStoryDocuments)
    .where(
      and(
        eq(workspaceNovelStoryDocuments.workspaceNovelId, bindingId),
        eq(workspaceNovelStoryDocuments.docKind, input.docKind)
      )
    )
    .limit(1);
  if (!row) {
    return {
      workspaceId: input.workspaceId,
      novelId: input.novelId,
      docKind: input.docKind,
      version: null,
      document: null,
      updatedAt: null,
    };
  }
  return {
    workspaceId: input.workspaceId,
    novelId: input.novelId,
    docKind: input.docKind,
    version: row.version,
    // Only this service ever writes contentJson, and only after it passed the
    // matching schema - re-validating on read keeps a corrupted row from
    // being handed to a caller as if it were a valid document.
    document: parseStoredDocument(input.docKind, row.contentJson),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function parseStoredDocument(docKind: StoryDocumentKind, contentJson: string): unknown {
  const schema = docKind === "memory" ? NovelMemoryDocumentSchema : StoryStandardsDocumentSchema;
  const parsed = schema.safeParse(JSON.parse(contentJson));
  if (!parsed.success) {
    throw new WorkspaceStoryContextError(
      "STORY_DOCUMENT_INVALID",
      "Stored story document failed validation."
    );
  }
  return parsed.data;
}

/**
 * One compare-and-swap path for both document kinds. `expectedVersion` is
 * PUT-style: null means the document must NOT exist yet, a number means it
 * must exist at exactly that version; anything else is
 * STORY_DOCUMENT_CONFLICT and nothing is written.
 */
type StoryDocumentTarget = { version: number; document: unknown };

async function mutateStoryDocument<T>(
  input: StoryContextTarget,
  plan: {
    docKind: StoryDocumentKind;
    expectedVersion: number | null;
    compute: (current: StoryDocumentTarget | null) => {
      contentJson: string;
      changed: boolean;
      result: T;
    };
  }
): Promise<T & { version: number; unchanged: boolean }> {
  const db = await database();
  const bindingId = await requireBoundWorkspaceNovel(db, input);
  return await db.transaction(async (tx: any) => {
    await lockActiveNovelBinding(tx, bindingId);
    const [row] = await tx
      .select()
      .from(workspaceNovelStoryDocuments)
      .where(
        and(
          eq(workspaceNovelStoryDocuments.workspaceNovelId, bindingId),
          eq(workspaceNovelStoryDocuments.docKind, plan.docKind)
        )
      )
      .limit(1);
    const currentVersion = row ? (row.version as number) : null;
    if (plan.expectedVersion !== currentVersion) {
      throw new WorkspaceStoryContextError(
        "STORY_DOCUMENT_CONFLICT",
        "The story document changed before this update could be applied."
      );
    }
    const computed = plan.compute(
      row
        ? { version: row.version, document: parseStoredDocument(plan.docKind, row.contentJson) }
        : null
    );
    if (!row) {
      await tx.insert(workspaceNovelStoryDocuments).values({
        workspaceNovelId: bindingId,
        docKind: plan.docKind,
        contentJson: computed.contentJson,
        version: 1,
        updatedByUserId: input.actorUserId,
      });
      return { ...computed.result, version: 1, unchanged: false };
    }
    if (computed.changed) {
      // The binding lock serializes writers, so this always matches one row;
      // the version predicate is kept so a skipped lock can never overwrite.
      const updated = await tx
        .update(workspaceNovelStoryDocuments)
        .set({
          contentJson: computed.contentJson,
          version: row.version + 1,
          updatedByUserId: input.actorUserId,
        })
        .where(
          and(
            eq(workspaceNovelStoryDocuments.id, row.id),
            eq(workspaceNovelStoryDocuments.version, row.version)
          )
        );
      if (affectedRowCount(updated) !== 1) {
        throw new WorkspaceStoryContextError(
          "STORY_DOCUMENT_CONFLICT",
          "The story document changed before this update could be applied."
        );
      }
    }
    return {
      ...computed.result,
      version: computed.changed ? row.version + 1 : row.version,
      unchanged: !computed.changed,
    };
  });
}

/** Replaces the whole Story Standards document under compare-and-swap. */
export async function setStoryStandards(input: StoryContextTarget & {
  document: unknown;
  expectedVersion: number | null;
}) {
  const document = parseWith(
    StoryStandardsDocumentSchema,
    input.document,
    "STORY_DOCUMENT_INVALID",
    "Story Standards"
  );
  const contentJson = JSON.stringify(document);
  return await mutateStoryDocument(input, {
    docKind: "standards",
    expectedVersion: input.expectedVersion,
    compute: current => ({
      contentJson,
      changed: current === null || JSON.stringify(current.document) !== contentJson,
      result: {},
    }),
  });
}

/**
 * Applies a delta (upsert by key + removeKeys) to Novel Memory under
 * compare-and-swap. The response carries only the per-key index - the memory
 * itself is read with getStoryDocument / novel_memory.get.
 */
export async function updateNovelMemory(input: StoryContextTarget & {
  delta: unknown;
  expectedVersion: number | null;
}) {
  const delta = parseWith(
    NovelMemoryDeltaSchema,
    input.delta,
    "STORY_DOCUMENT_INVALID",
    "Novel Memory update"
  );
  return await mutateStoryDocument(input, {
    docKind: "memory",
    expectedVersion: input.expectedVersion,
    compute: current => {
      // parseStoredDocument already validated the stored document.
      const applied = applyNovelMemoryDelta(
        (current?.document as NovelMemoryDocument | undefined) ?? EMPTY_NOVEL_MEMORY_DOCUMENT,
        delta
      );
      if (!applied.ok) {
        throw new WorkspaceStoryContextError(
          "STORY_MEMORY_LIMIT",
          "Novel Memory exceeds the allowed number of entries."
        );
      }
      return {
        contentJson: JSON.stringify(applied.document),
        changed: applied.changed,
        result: { entries: novelMemoryIndex(applied.document) },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// Story data entries (workspaceNovelStoryEntries)
// ---------------------------------------------------------------------------

const StoryEntryListCursorSchema = z
  .object({
    k: StoryEntryKindSchema,
    s: z.number().int().min(0),
    i: z.number().int().positive(),
  })
  .strict();

function toStoryEntryRecord(row: any): StoryEntryRecord {
  return {
    entryId: Number(row.id),
    kind: row.entryKind,
    entryKey: row.entryKey,
    name: row.name,
    summary: row.summary ?? null,
    sortOrder: row.sortOrder === null || row.sortOrder === undefined ? null : Number(row.sortOrder),
    status: row.status,
    sourceChapterNumber: row.sourceChapterNumber ?? null,
    attributes: JSON.parse(row.attributesJson),
    version: Number(row.version),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

/**
 * Story data entries of one novel, ordered by (kind, sortOrder with unsorted
 * entries last, id) and paginated with an opaque keyset cursor. Active
 * entries only unless status is "all" or "retired".
 */
export async function listStoryEntries(input: StoryContextTarget & {
  kind?: StoryEntryKind;
  status?: StoryEntryStatus | "all";
  cursor?: string | null;
  limit?: number;
}): Promise<{
  workspaceId: number;
  novelId: number;
  kind: StoryEntryKind | null;
  status: StoryEntryStatus | "all";
  total: number;
  entries: StoryEntryRecord[];
  page: { limit: number; returned: number; nextCursor: string | null };
}> {
  const db = await database();
  const bindingId = await requireBoundWorkspaceNovel(db, input);
  const status = input.status ?? "active";
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? STORY_ENTRY_LIST_DEFAULT_LIMIT), 1),
    STORY_ENTRY_LIST_MAX_LIMIT
  );

  const filters = [eq(workspaceNovelStoryEntries.workspaceNovelId, bindingId)];
  if (input.kind !== undefined && input.kind !== null) {
    filters.push(eq(workspaceNovelStoryEntries.entryKind, input.kind));
  }
  if (status !== "all") {
    filters.push(eq(workspaceNovelStoryEntries.status, status));
  }

  const [countRow] = await db
    .select({ total: sql<string>`count(*)` })
    .from(workspaceNovelStoryEntries)
    .where(and(...filters));

  const cursor =
    input.cursor !== undefined && input.cursor !== null && input.cursor !== ""
      ? decodeStoryCursor(StoryEntryListCursorSchema, input.cursor)
      : null;
  if (cursor === null && input.cursor) {
    throw new WorkspaceStoryContextError("STORY_ENTRY_INVALID", "Story data cursor is invalid.");
  }
  const pageFilters = cursor
    ? [
        ...filters,
        sql`(${workspaceNovelStoryEntries.entryKind}, coalesce(${workspaceNovelStoryEntries.sortOrder}, ${UNSORTED_KEY}), ${workspaceNovelStoryEntries.id}) > (${cursor.k}, ${cursor.s}, ${cursor.i})`,
      ]
    : filters;

  const rows = await db
    .select()
    .from(workspaceNovelStoryEntries)
    .where(and(...pageFilters))
    .orderBy(
      asc(workspaceNovelStoryEntries.entryKind),
      sql`coalesce(${workspaceNovelStoryEntries.sortOrder}, ${UNSORTED_KEY})`,
      asc(workspaceNovelStoryEntries.id)
    )
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const last = page[page.length - 1];
  return {
    workspaceId: input.workspaceId,
    novelId: input.novelId,
    kind: input.kind ?? null,
    status,
    total: Number(countRow?.total ?? 0),
    entries: page.map(toStoryEntryRecord),
    page: {
      limit,
      returned: page.length,
      nextCursor:
        hasMore && last
          ? encodeStoryCursor({
              k: last.entryKind,
              s: last.sortOrder === null ? UNSORTED_KEY : Number(last.sortOrder),
              i: Number(last.id),
            })
          : null,
    },
  };
}

/**
 * Creates or replaces one story data entry. `expectedVersion` (part of the
 * entry) is PUT-style: null creates and fails with STORY_ENTRY_CONFLICT if
 * the key already exists; a number replaces the entry only when it is at
 * exactly that version.
 */
export async function upsertStoryEntry(input: StoryContextTarget & {
  entry: unknown;
}): Promise<{ created: boolean; entry: StoryEntryRecord }> {
  const entry = parseWith(
    StoryEntryUpsertSchema,
    input.entry,
    "STORY_ENTRY_INVALID",
    "Story data entry"
  );
  const expectedVersion = entry.expectedVersion ?? null;
  const db = await database();
  const bindingId = await requireBoundWorkspaceNovel(db, input);
  return await db.transaction(async (tx: any) => {
    await lockActiveNovelBinding(tx, bindingId);
    const [existing] = await tx
      .select()
      .from(workspaceNovelStoryEntries)
      .where(
        and(
          eq(workspaceNovelStoryEntries.workspaceNovelId, bindingId),
          eq(workspaceNovelStoryEntries.entryKind, entry.kind),
          eq(workspaceNovelStoryEntries.entryKey, entry.entryKey)
        )
      )
      .limit(1);

    const values = {
      name: entry.name,
      summary: entry.summary ?? null,
      attributesJson: JSON.stringify(sortJsonKeys(entry.attributes)),
      sortOrder: entry.sortOrder,
      status: entry.status,
      sourceChapterNumber: entry.sourceChapterNumber ?? null,
      updatedByUserId: input.actorUserId,
    };

    if (expectedVersion === null) {
      if (existing) {
        throw new WorkspaceStoryContextError(
          "STORY_ENTRY_CONFLICT",
          "A story data entry with this key already exists."
        );
      }
      const [countRow] = await tx
        .select({ total: sql<string>`count(*)` })
        .from(workspaceNovelStoryEntries)
        .where(eq(workspaceNovelStoryEntries.workspaceNovelId, bindingId));
      if (Number(countRow?.total ?? 0) >= STORY_ENTRIES_MAX_PER_NOVEL) {
        throw new WorkspaceStoryContextError(
          "STORY_ENTRY_LIMIT",
          "This novel already has the maximum number of story data entries."
        );
      }
      const result = await tx.insert(workspaceNovelStoryEntries).values({
        workspaceNovelId: bindingId,
        entryKind: entry.kind,
        entryKey: entry.entryKey,
        version: 1,
        createdByUserId: input.actorUserId,
        ...values,
      });
      const header = Array.isArray(result) ? result[0] : result;
      const entryId = Number((header as { insertId?: number } | undefined)?.insertId);
      if (!Number.isInteger(entryId) || entryId <= 0) {
        throw new WorkspaceStoryContextError(
          "DATABASE_UNAVAILABLE",
          "Story data entry was not persisted."
        );
      }
      const [created] = await tx
        .select()
        .from(workspaceNovelStoryEntries)
        .where(eq(workspaceNovelStoryEntries.id, entryId))
        .limit(1);
      return { created: true, entry: toStoryEntryRecord(created) };
    }

    if (!existing || Number(existing.version) !== expectedVersion) {
      throw new WorkspaceStoryContextError(
        "STORY_ENTRY_CONFLICT",
        "The story data entry changed before this update could be applied."
      );
    }
    const updated = await tx
      .update(workspaceNovelStoryEntries)
      .set({ ...values, version: existing.version + 1 })
      .where(
        and(
          eq(workspaceNovelStoryEntries.id, existing.id),
          eq(workspaceNovelStoryEntries.version, expectedVersion)
        )
      );
    if (affectedRowCount(updated) !== 1) {
      throw new WorkspaceStoryContextError(
        "STORY_ENTRY_CONFLICT",
        "The story data entry changed before this update could be applied."
      );
    }
    const [replaced] = await tx
      .select()
      .from(workspaceNovelStoryEntries)
      .where(eq(workspaceNovelStoryEntries.id, existing.id))
      .limit(1);
    return { created: false, entry: toStoryEntryRecord(replaced) };
  });
}
