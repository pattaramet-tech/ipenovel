import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  workspaceEditorialReviewCheckpoints,
  workspaceEditorialReviewIssues,
  workspaceEditorialWorkItems,
} from "../../drizzle/schema";
import { getDb } from "../db";
import type { EditorialAccessPolicy } from "./editorialAccess.service";
import { lockActiveNovelBinding, requireBoundWorkspaceNovel } from "./novelBindingAccess.service";
import {
  DEFAULT_REVIEW_CHECKPOINT_KEY,
  EDITORIAL_REVIEW_STATUSES,
  ReviewCheckpointInputSchema,
  ReviewCheckpointCursorSchema,
  ReviewIssueInputSchema,
  ReviewIssueStatusUpdateSchema,
  normalizeReviewIssue,
  reviewIssuePayloadSha256,
  type EditorialReviewStatus,
  type ReviewIssueRecord,
} from "./editorialReview.domain";

// IPE-PLUGIN-001E editorial review service - the Editorial Issue Log and the
// review Checkpoints of one workspace-bound novel.
//
// Same discipline as the 001D editorial services: tenant proof first
// (requireBoundWorkspaceNovel), every write under the per-novel binding lock,
// optimistic concurrency on `version`, and idempotency keys on issue.log that
// mirror applyEditorialEditorEdit - the same key + the same payload + the
// same actor replays the stored result, anything else is a conflict.

// The SAME schemas define the plugin's strict tool arguments (the plugin may
// only import this module from server/workspace).
export {
  EDITORIAL_REVIEW_STATUSES,
  ReviewCheckpointInputSchema,
  ReviewCheckpointCursorSchema,
  ReviewIssueAnchorSchema,
  ReviewIssueInputSchema,
  ReviewIssueStatusUpdateFieldsSchema,
  hasIssueUpdateChange,
} from "./editorialReview.domain";

export const EDITORIAL_REVIEW_IDEMPOTENCY_KEY_MIN = 8;
export const EDITORIAL_REVIEW_IDEMPOTENCY_KEY_MAX = 255;
export const REVIEW_ISSUE_LIST_DEFAULT_LIMIT = 50;
export const REVIEW_ISSUE_LIST_MAX_LIMIT = 200;

/** "outstanding" = still to be worked on (open or accepted). */
export type ReviewIssueStatusFilter = EditorialReviewStatus | "outstanding" | "all";

export class WorkspaceEditorialReviewError extends Error {
  constructor(
    readonly code:
      | "DATABASE_UNAVAILABLE"
      | "ISSUE_INVALID"
      | "ISSUE_CONFLICT"
      | "ISSUE_NOT_FOUND"
      | "CHECKPOINT_INVALID"
      | "CHECKPOINT_CONFLICT",
    message: string
  ) {
    super(message);
    this.name = "WorkspaceEditorialReviewError";
  }
}

type ReviewTarget = {
  actorUserId: number;
  workspaceId: number;
  novelId: number;
  /** IPE-PLUGIN-001E: set by server/plugin wiring only - never client input. */
  accessPolicy?: EditorialAccessPolicy;
};

async function database() {
  const db = await getDb();
  if (!db) {
    throw new WorkspaceEditorialReviewError(
      "DATABASE_UNAVAILABLE",
      "Editorial review database is unavailable."
    );
  }
  return db;
}

function parseWith<T>(
  schema: z.ZodType<T>,
  value: unknown,
  code: "ISSUE_INVALID" | "CHECKPOINT_INVALID",
  what: string
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    // The detail stays in the server-side error message only - the plugin
    // answers tool callers with a fixed text, never this string.
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new WorkspaceEditorialReviewError(code, `${what} failed validation: ${where}${issue?.message ?? ""}`);
  }
  return parsed.data;
}

function affectedRowCount(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function toIssueRecord(row: any): ReviewIssueRecord {
  return {
    issueId: Number(row.id),
    category: row.category as ReviewIssueRecord["category"],
    severity: row.severity,
    title: row.title,
    detail: row.detail,
    evidence: row.evidence ?? null,
    standardRuleId: row.standardRuleId ?? null,
    checkerFindingKey: row.checkerFindingKey ?? null,
    dedupeKey: row.dedupeKey ?? null,
    status: row.status,
    statusNote: row.statusNote ?? null,
    anchor: {
      packId: row.workItemId === null || row.workItemId === undefined ? null : Number(row.workItemId),
      sourceTabId: row.sourceTabId ?? null,
      chapterNumber: row.chapterNumber ?? null,
      paragraphKey: row.paragraphKey ?? null,
      paragraphFingerprint: row.paragraphFingerprint ?? null,
    },
    version: Number(row.version),
    createdByUserId: Number(row.createdByUserId),
    updatedByUserId: Number(row.updatedByUserId),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

const ReviewIssueListCursorSchema = z.object({ i: z.number().int().positive() }).strict();

// ---------------------------------------------------------------------------
// Editorial Issue Log (workspaceEditorialReviewIssues)
// ---------------------------------------------------------------------------

/** Issues of one novel in creation order, paginated with an opaque keyset cursor. */
export async function listReviewIssues(input: ReviewTarget & {
  status?: ReviewIssueStatusFilter;
  packId?: number | null;
  cursor?: string | null;
  limit?: number;
}): Promise<{
  workspaceId: number;
  novelId: number;
  status: ReviewIssueStatusFilter;
  packId: number | null;
  total: number;
  issues: ReviewIssueRecord[];
  page: { limit: number; returned: number; nextCursor: string | null };
}> {
  const db = await database();
  const bindingId = await requireBoundWorkspaceNovel(db, input);
  const status = input.status ?? "outstanding";
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? REVIEW_ISSUE_LIST_DEFAULT_LIMIT), 1),
    REVIEW_ISSUE_LIST_MAX_LIMIT
  );

  const filters = [eq(workspaceEditorialReviewIssues.workspaceNovelId, bindingId)];
  if (status === "outstanding") {
    filters.push(inArray(workspaceEditorialReviewIssues.status, ["open", "accepted"]));
  } else if (status !== "all") {
    filters.push(eq(workspaceEditorialReviewIssues.status, status));
  }
  // A packId from another novel simply matches no row - no existence oracle.
  if (input.packId !== undefined && input.packId !== null) {
    filters.push(eq(workspaceEditorialReviewIssues.workItemId, input.packId));
  }

  const [countRow] = await db
    .select({ total: sql<string>`count(*)` })
    .from(workspaceEditorialReviewIssues)
    .where(and(...filters));

  const pageFilters = [...filters];
  if (input.cursor) {
    const cursor = decodeCursor(ReviewIssueListCursorSchema, input.cursor);
    pageFilters.push(gt(workspaceEditorialReviewIssues.id, cursor.i));
  }

  const rows = await db
    .select()
    .from(workspaceEditorialReviewIssues)
    .where(and(...pageFilters))
    .orderBy(asc(workspaceEditorialReviewIssues.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    workspaceId: input.workspaceId,
    novelId: input.novelId,
    status,
    packId: input.packId ?? null,
    total: Number(countRow?.total ?? 0),
    issues: page.map(toIssueRecord),
    page: {
      limit,
      returned: page.length,
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(JSON.stringify({ i: Number(last.id) }), "utf8").toString("base64url")
          : null,
    },
  };
}

function decodeCursor<T>(schema: z.ZodType<T>, value: string): T {
  try {
    const parsed = schema.safeParse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    if (parsed.success) return parsed.data;
  } catch {
    // fall through to the fixed invalid-cursor error below
  }
  throw new WorkspaceEditorialReviewError("ISSUE_INVALID", "Issue list cursor is invalid.");
}

/**
 * Appends one issue to the Editorial Issue Log.
 *
 * Idempotency (same key + same payload + same actor replays the stored
 * issue; anything else is ISSUE_CONFLICT) and dedupe (while an open /
 * accepted / ignored issue carries the same dedupeKey, that issue is returned
 * with duplicate: true and nothing is inserted) are both decided under the
 * per-novel binding lock, so two concurrent reviews can never log the same
 * problem twice.
 */
export async function logReviewIssue(input: ReviewTarget & {
  issue: unknown;
  idempotencyKey: string;
}): Promise<{ replayed: boolean; duplicate: boolean; issue: ReviewIssueRecord }> {
  const issue = parseWith(ReviewIssueInputSchema, input.issue, "ISSUE_INVALID", "Editorial issue");
  const normalized = normalizeReviewIssue(issue);
  const idempotencyKey = String(input.idempotencyKey ?? "").trim();
  if (
    idempotencyKey.length < EDITORIAL_REVIEW_IDEMPOTENCY_KEY_MIN ||
    idempotencyKey.length > EDITORIAL_REVIEW_IDEMPOTENCY_KEY_MAX
  ) {
    throw new WorkspaceEditorialReviewError(
      "ISSUE_INVALID",
      "Editorial issue idempotency key length is invalid."
    );
  }
  const payloadSha256 = reviewIssuePayloadSha256(issue);
  const db = await database();
  const bindingId = await requireBoundWorkspaceNovel(db, input);
  return await db.transaction(async (tx: any) => {
    await lockActiveNovelBinding(tx, bindingId);

    const [existing] = await tx
      .select()
      .from(workspaceEditorialReviewIssues)
      .where(
        and(
          eq(workspaceEditorialReviewIssues.workspaceNovelId, bindingId),
          eq(workspaceEditorialReviewIssues.idempotencyKey, idempotencyKey)
        )
      )
      .limit(1);
    if (existing) {
      if (
        existing.payloadSha256 === payloadSha256 &&
        Number(existing.createdByUserId) === input.actorUserId
      ) {
        return { replayed: true, duplicate: false, issue: toIssueRecord(existing) };
      }
      throw new WorkspaceEditorialReviewError(
        "ISSUE_CONFLICT",
        "Editorial issue idempotency key was reused with another payload."
      );
    }

    // An anchored pack must belong to THIS novel binding.
    if (normalized.anchor.packId !== null) {
      const [pack] = await tx
        .select({ id: workspaceEditorialWorkItems.id })
        .from(workspaceEditorialWorkItems)
        .where(
          and(
            eq(workspaceEditorialWorkItems.id, normalized.anchor.packId),
            eq(workspaceEditorialWorkItems.workspaceNovelId, bindingId)
          )
        )
        .limit(1);
      if (!pack) {
        throw new WorkspaceEditorialReviewError(
          "ISSUE_INVALID",
          "The anchored pack does not belong to this novel."
        );
      }
    }

    if (normalized.dedupeKey !== null) {
      const [twin] = await tx
        .select()
        .from(workspaceEditorialReviewIssues)
        .where(
          and(
            eq(workspaceEditorialReviewIssues.workspaceNovelId, bindingId),
            eq(workspaceEditorialReviewIssues.dedupeKey, normalized.dedupeKey),
            inArray(workspaceEditorialReviewIssues.status, ["open", "accepted", "ignored"])
          )
        )
        .orderBy(asc(workspaceEditorialReviewIssues.id))
        .limit(1);
      if (twin) {
        return { replayed: false, duplicate: true, issue: toIssueRecord(twin) };
      }
    }

    const result = await tx.insert(workspaceEditorialReviewIssues).values({
      workspaceNovelId: bindingId,
      workItemId: normalized.anchor.packId,
      sourceTabId: normalized.anchor.sourceTabId,
      chapterNumber: normalized.anchor.chapterNumber,
      paragraphKey: normalized.anchor.paragraphKey,
      paragraphFingerprint: normalized.anchor.paragraphFingerprint,
      evidence: normalized.evidence,
      category: normalized.category,
      severity: normalized.severity,
      title: normalized.title,
      detail: normalized.detail,
      standardRuleId: normalized.standardRuleId,
      checkerFindingKey: normalized.checkerFindingKey,
      status: "open",
      dedupeKey: normalized.dedupeKey,
      idempotencyKey,
      payloadSha256,
      version: 1,
      createdByUserId: input.actorUserId,
      updatedByUserId: input.actorUserId,
    });
    const header = Array.isArray(result) ? result[0] : result;
    const issueId = Number((header as { insertId?: number } | undefined)?.insertId);
    if (!Number.isInteger(issueId) || issueId <= 0) {
      throw new WorkspaceEditorialReviewError(
        "DATABASE_UNAVAILABLE",
        "Editorial issue was not persisted."
      );
    }
    const [created] = await tx
      .select()
      .from(workspaceEditorialReviewIssues)
      .where(eq(workspaceEditorialReviewIssues.id, issueId))
      .limit(1);
    return { replayed: false, duplicate: false, issue: toIssueRecord(created) };
  });
}

/** Changes the status and/or the note of one issue under compare-and-swap. */
export async function updateReviewIssue(input: ReviewTarget & {
  issueId: number;
  update: unknown;
}): Promise<{ issue: ReviewIssueRecord }> {
  const update = parseWith(
    ReviewIssueStatusUpdateSchema,
    input.update,
    "ISSUE_INVALID",
    "Issue update"
  );
  const db = await database();
  const bindingId = await requireBoundWorkspaceNovel(db, input);
  return await db.transaction(async (tx: any) => {
    await lockActiveNovelBinding(tx, bindingId);
    const [row] = await tx
      .select()
      .from(workspaceEditorialReviewIssues)
      .where(
        and(
          eq(workspaceEditorialReviewIssues.id, input.issueId),
          eq(workspaceEditorialReviewIssues.workspaceNovelId, bindingId)
        )
      )
      .limit(1);
    // Another novel's issue id is indistinguishable from a nonexistent one.
    if (!row) {
      throw new WorkspaceEditorialReviewError("ISSUE_NOT_FOUND", "Editorial issue was not found.");
    }
    if (Number(row.version) !== update.expectedVersion) {
      throw new WorkspaceEditorialReviewError(
        "ISSUE_CONFLICT",
        "The editorial issue changed before this update could be applied."
      );
    }
    const updated = await tx
      .update(workspaceEditorialReviewIssues)
      .set({
        ...(update.status !== undefined ? { status: update.status } : {}),
        ...(update.note !== undefined ? { statusNote: update.note } : {}),
        version: row.version + 1,
        updatedByUserId: input.actorUserId,
      })
      .where(
        and(
          eq(workspaceEditorialReviewIssues.id, row.id),
          eq(workspaceEditorialReviewIssues.version, update.expectedVersion)
        )
      );
    if (affectedRowCount(updated) !== 1) {
      throw new WorkspaceEditorialReviewError(
        "ISSUE_CONFLICT",
        "The editorial issue changed before this update could be applied."
      );
    }
    const [replaced] = await tx
      .select()
      .from(workspaceEditorialReviewIssues)
      .where(eq(workspaceEditorialReviewIssues.id, row.id))
      .limit(1);
    return { issue: toIssueRecord(replaced) };
  });
}

// ---------------------------------------------------------------------------
// Review Checkpoints (workspaceEditorialReviewCheckpoints)
// ---------------------------------------------------------------------------

type ReviewCheckpointView = {
  workspaceId: number;
  novelId: number;
  checkpointKey: string;
  /** null while this checkpoint has never been saved. */
  version: number | null;
  cursor: unknown | null;
  notes: string | null;
  updatedAt: string | null;
};

export async function getReviewCheckpoint(
  input: ReviewTarget & { checkpointKey?: string | null }
): Promise<ReviewCheckpointView> {
  const db = await database();
  const bindingId = await requireBoundWorkspaceNovel(db, input);
  const checkpointKey = input.checkpointKey || DEFAULT_REVIEW_CHECKPOINT_KEY;
  const view: ReviewCheckpointView = {
    workspaceId: input.workspaceId,
    novelId: input.novelId,
    checkpointKey,
    version: null,
    cursor: null,
    notes: null,
    updatedAt: null,
  };
  const [row] = await db
    .select()
    .from(workspaceEditorialReviewCheckpoints)
    .where(
      and(
        eq(workspaceEditorialReviewCheckpoints.workspaceNovelId, bindingId),
        eq(workspaceEditorialReviewCheckpoints.checkpointKey, checkpointKey)
      )
    )
    .limit(1);
  if (!row) return view;
  return {
    ...view,
    version: Number(row.version),
    cursor: parseCheckpointCursor(row.cursorJson),
    notes: row.notes ?? null,
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function parseCheckpointCursor(cursorJson: string): unknown {
  // Only this service ever writes cursorJson, and only after it passed the
  // schema - re-validating on read keeps a corrupted row from being handed
  // to a caller as if it were a valid cursor.
  const parsed = ReviewCheckpointCursorSchema.safeParse(JSON.parse(cursorJson));
  if (!parsed.success) {
    throw new WorkspaceEditorialReviewError("CHECKPOINT_INVALID", "Stored review checkpoint cursor is invalid.");
  }
  return parsed.data;
}

/**
 * Saves (creates or replaces) a review checkpoint. `expectedVersion` is
 * PUT-style: null means it must not exist yet, a number means it must be at
 * exactly that version; anything else is CHECKPOINT_CONFLICT and nothing is
 * written. The cursor is replaced; the notes follow the issue-update rule - a
 * string sets/replaces them, null clears them, omitting them keeps the stored
 * ones - so saving a position never silently drops the working notes.
 */
export async function setReviewCheckpoint(input: ReviewTarget & {
  checkpoint: unknown;
}): Promise<{ checkpointKey: string; version: number; unchanged: boolean }> {
  const checkpoint = parseWith(
    ReviewCheckpointInputSchema,
    input.checkpoint,
    "CHECKPOINT_INVALID",
    "Review checkpoint"
  );
  const checkpointKey = checkpoint.checkpointKey || DEFAULT_REVIEW_CHECKPOINT_KEY;
  const cursorJson = JSON.stringify(checkpoint.cursor);
  const expectedVersion = checkpoint.expectedVersion ?? null;
  const db = await database();
  const bindingId = await requireBoundWorkspaceNovel(db, input);
  return await db.transaction(async (tx: any) => {
    await lockActiveNovelBinding(tx, bindingId);
    const [row] = await tx
      .select()
      .from(workspaceEditorialReviewCheckpoints)
      .where(
        and(
          eq(workspaceEditorialReviewCheckpoints.workspaceNovelId, bindingId),
          eq(workspaceEditorialReviewCheckpoints.checkpointKey, checkpointKey)
        )
      )
      .limit(1);
    const currentVersion = row ? Number(row.version) : null;
    if (expectedVersion !== currentVersion) {
      throw new WorkspaceEditorialReviewError(
        "CHECKPOINT_CONFLICT",
        "The review checkpoint changed before it could be saved."
      );
    }
    const notes = checkpoint.notes !== undefined ? checkpoint.notes : (row?.notes ?? null);
    if (!row) {
      await tx.insert(workspaceEditorialReviewCheckpoints).values({
        workspaceNovelId: bindingId,
        checkpointKey,
        cursorJson,
        notes,
        version: 1,
        updatedByUserId: input.actorUserId,
      });
      return { checkpointKey, version: 1, unchanged: false };
    }
    const unchanged = row.cursorJson === cursorJson && (row.notes ?? null) === notes;
    if (!unchanged) {
      const updated = await tx
        .update(workspaceEditorialReviewCheckpoints)
        .set({
          cursorJson,
          notes,
          version: row.version + 1,
          updatedByUserId: input.actorUserId,
        })
        .where(
          and(
            eq(workspaceEditorialReviewCheckpoints.id, row.id),
            eq(workspaceEditorialReviewCheckpoints.version, row.version)
          )
        );
      if (affectedRowCount(updated) !== 1) {
        throw new WorkspaceEditorialReviewError(
          "CHECKPOINT_CONFLICT",
          "The review checkpoint changed before it could be saved."
        );
      }
    }
    return { checkpointKey, version: unchanged ? Number(row.version) : Number(row.version) + 1, unchanged };
  });
}
