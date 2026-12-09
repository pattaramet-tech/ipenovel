import { z } from "zod";
import { StoryKeySchema, storyPayloadSha256 } from "./storyContext.domain";

// IPE-PLUGIN-001E editorial review domain - the pure contracts for the
// Editorial Issue Log (what a review found) and the review Checkpoints (where
// a continuous review stopped). No DB and no service imports; the workspace
// service parses every write with these schemas, and server/plugin reuses the
// SAME schemas for its strict tool arguments (re-exported through
// editorialReview.service).

export const EDITORIAL_REVIEW_CATEGORIES = [
  /** เนื้อหาไม่ต่อเนื่อง - a chapter that does not follow from the previous one. */
  "continuity",
  /** Chapter numbering / order / pack structure. */
  "structure",
  "character",
  "setting",
  "power_system",
  "plot",
  "pacing",
  "style",
  "language",
  "formatting",
  /** Contradicts an established fact (Novel Memory / story data / an earlier chapter). */
  "consistency",
  "other",
] as const;
export type EditorialReviewCategory = (typeof EDITORIAL_REVIEW_CATEGORIES)[number];

export const EDITORIAL_REVIEW_SEVERITIES = ["info", "warning", "error"] as const;
export type EditorialReviewSeverity = (typeof EDITORIAL_REVIEW_SEVERITIES)[number];

/** The vocabulary of workspaceEditorialCheckerFindingStates.disposition, reused on purpose. */
export const EDITORIAL_REVIEW_STATUSES = ["open", "accepted", "fixed", "ignored"] as const;
export type EditorialReviewStatus = (typeof EDITORIAL_REVIEW_STATUSES)[number];

export const DEFAULT_REVIEW_CHECKPOINT_KEY = "default";

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const nullableText = (max: number) =>
  z.preprocess(
    value => (typeof value === "string" && value.trim() === "" ? null : value),
    z.string().max(max).nullable()
  );
const optionalNullableText = (max: number) => nullableText(max).optional();

/**
 * WHERE an issue sits, in the STABLE editorial identities (see
 * editorialIdentityContract.domain.ts): the pack (work item id), its source
 * tab, and the chapter number. Draft tab ids and paragraph keys are re-minted
 * on every draft version, so they are kept only as point-in-time evidence.
 * Every field is optional; a novel-level issue carries no anchor at all.
 */
export const ReviewIssueAnchorSchema = z
  .object({
    packId: z.number().int().positive().nullable().optional().describe("Episode pack id (packId)."),
    sourceTabId: z
      .string()
      .min(1)
      .max(255)
      .nullable()
      .optional()
      .describe("sourceTabId of the chapter tab - the identity that survives draft edits."),
    chapterNumber: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .nullable()
      .optional()
      .describe("Chapter number as shown by chapter.list / chapter.read."),
    paragraphKey: sha256Hex.nullable().optional(),
    paragraphFingerprint: sha256Hex.nullable().optional(),
  })
  .strict()
  .superRefine((anchor, ctx) => {
    if (anchor.sourceTabId != null && anchor.packId == null) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceTabId"],
        message: "A sourceTabId anchor requires the pack it belongs to.",
      });
    }
    if (anchor.paragraphKey != null && anchor.sourceTabId == null) {
      ctx.addIssue({
        code: "custom",
        path: ["paragraphKey"],
        message: "A paragraph anchor requires the chapter (sourceTabId) it belongs to.",
      });
    }
    if (anchor.paragraphFingerprint != null && anchor.paragraphKey == null) {
      ctx.addIssue({
        code: "custom",
        path: ["paragraphFingerprint"],
        message: "A paragraphFingerprint anchor requires its paragraphKey.",
      });
    }
  });
export type ReviewIssueAnchorInput = z.infer<typeof ReviewIssueAnchorSchema>;

/** The anchor with every absent field normalized to null. */
export type ReviewIssueAnchor = {
  packId: number | null;
  sourceTabId: string | null;
  chapterNumber: string | null;
  paragraphKey: string | null;
  paragraphFingerprint: string | null;
};

export const ReviewIssueInputSchema = z
  .object({
    category: z.enum(EDITORIAL_REVIEW_CATEGORIES),
    severity: z.enum(EDITORIAL_REVIEW_SEVERITIES),
    title: z.string().trim().min(1).max(255),
    detail: z.string().max(4000).describe("What is wrong, and what the editor should change."),
    /** Bounded quote of the offending text, captured when the issue is logged. */
    evidence: optionalNullableText(1000).describe("Short quote of the offending text (max 1000 characters)."),
    /** ruleId of a Story Standards rule this issue violates. */
    standardRuleId: StoryKeySchema.nullable().optional(),
    /** findingKey of a checker finding this issue is about. */
    checkerFindingKey: sha256Hex.nullable().optional(),
    /**
     * Domain-level identity of the problem (e.g. "continuity:ch12:hero-scar").
     * While an open / accepted / ignored issue with this key exists, logging
     * it again returns that issue instead of adding a duplicate; a fixed
     * issue can be raised again (regression).
     */
    dedupeKey: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .nullable()
      .optional()
      .describe("Stable identity of the problem, so a re-run of the same review cannot log it twice."),
    anchor: ReviewIssueAnchorSchema.optional().describe("Where the issue sits; omit for a novel-level issue."),
  })
  .strict();
export type ReviewIssueInput = z.infer<typeof ReviewIssueInputSchema>;

/** Decides idempotency replay vs conflict - everything except the idempotency key itself. */
export function reviewIssuePayloadSha256(issue: ReviewIssueInput): string {
  return storyPayloadSha256("review-issue", normalizeReviewIssue(issue));
}

/** The canonical form that is hashed and persisted: absent optional fields become null. */
export function normalizeReviewIssue(issue: ReviewIssueInput): {
  category: EditorialReviewCategory;
  severity: EditorialReviewSeverity;
  title: string;
  detail: string;
  evidence: string | null;
  standardRuleId: string | null;
  checkerFindingKey: string | null;
  dedupeKey: string | null;
  anchor: ReviewIssueAnchor;
} {
  const anchor = issue.anchor;
  return {
    category: issue.category,
    severity: issue.severity,
    title: issue.title,
    detail: issue.detail,
    evidence: issue.evidence ?? null,
    standardRuleId: issue.standardRuleId ?? null,
    checkerFindingKey: issue.checkerFindingKey ?? null,
    dedupeKey: issue.dedupeKey ?? null,
    anchor: {
      packId: anchor?.packId ?? null,
      sourceTabId: anchor?.sourceTabId ?? null,
      chapterNumber: anchor?.chapterNumber ?? null,
      paragraphKey: anchor?.paragraphKey ?? null,
      paragraphFingerprint: anchor?.paragraphFingerprint ?? null,
    },
  };
}

/** The changeable part of an issue update - shared by the service input and the tool arguments. */
export const ReviewIssueStatusUpdateFieldsSchema = z
  .object({
    status: z.enum(EDITORIAL_REVIEW_STATUSES).optional(),
    /** A string sets/ replaces the note, null clears it, omitted leaves it alone. */
    note: z.string().max(2000).nullable().optional(),
  })
  .strict();

export const ReviewIssueStatusUpdateSchema = ReviewIssueStatusUpdateFieldsSchema.extend({
  expectedVersion: z.number().int().positive(),
})
  .strict()
  .superRefine((update, ctx) => {
    if (!hasIssueUpdateChange(update)) {
      ctx.addIssue({ code: "custom", message: "An issue update must change the status or the note." });
    }
  });
export type ReviewIssueStatusUpdate = z.infer<typeof ReviewIssueStatusUpdateSchema>;

/** True when the update carries something to change (a status, or a note that is set or cleared). */
export function hasIssueUpdateChange(update: { status?: unknown; note?: unknown }): boolean {
  return update.status !== undefined || update.note !== undefined;
}

/** The persisted shape every tool returns for one issue. */
export type ReviewIssueRecord = {
  issueId: number;
  category: EditorialReviewCategory;
  severity: EditorialReviewSeverity;
  title: string;
  detail: string;
  evidence: string | null;
  standardRuleId: string | null;
  checkerFindingKey: string | null;
  dedupeKey: string | null;
  status: EditorialReviewStatus;
  statusNote: string | null;
  anchor: ReviewIssueAnchor;
  version: number;
  createdByUserId: number;
  updatedByUserId: number;
  createdAt: string;
  updatedAt: string;
};

// ---------------------------------------------------------------------------
// Review Checkpoint
// ---------------------------------------------------------------------------

/** The review position - all fields optional, the agent decides what to track. */
export const ReviewCheckpointCursorSchema = z
  .object({
    packId: z.number().int().positive().nullable().optional(),
    chapterNumber: z.string().max(100).nullable().optional(),
    /** chapterId (a draft tab id) to resume at - valid for the draft version it was read from. */
    chapterId: z.number().int().positive().nullable().optional(),
    paragraphOrder: z.number().int().nonnegative().nullable().optional(),
    reviewed: z
      .object({
        packIds: z.array(z.number().int().positive()).max(200).default([]),
        chapterNumbers: z.array(z.string().max(100)).max(500).default([]),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();
export type ReviewCheckpointCursor = z.infer<typeof ReviewCheckpointCursorSchema>;

export const ReviewCheckpointInputSchema = z
  .object({
    /** Omitted/null addresses the single shared checkpoint of the novel. */
    checkpointKey: StoryKeySchema.nullable().optional(),
    cursor: ReviewCheckpointCursorSchema,
    notes: z
      .string()
      .max(20_000)
      .nullable()
      .optional()
      .describe(
        "Working notes for resuming the review: findings so far, open questions, next steps. Omit to keep the stored notes, pass null to clear them."
      ),
    /** Omitted/null = the checkpoint must not exist yet; a number = it must be at exactly that version. */
    expectedVersion: z.number().int().positive().nullable().optional(),
  })
  .strict();
export type ReviewCheckpointInput = z.infer<typeof ReviewCheckpointInputSchema>;
