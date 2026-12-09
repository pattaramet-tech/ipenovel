import { describe, expect, it } from "vitest";
import {
  DEFAULT_REVIEW_CHECKPOINT_KEY,
  EDITORIAL_REVIEW_CATEGORIES,
  EDITORIAL_REVIEW_STATUSES,
  ReviewCheckpointCursorSchema,
  ReviewCheckpointInputSchema,
  ReviewIssueAnchorSchema,
  ReviewIssueInputSchema,
  ReviewIssueStatusUpdateSchema,
  hasIssueUpdateChange,
  normalizeReviewIssue,
  reviewIssuePayloadSha256,
} from "./editorialReview.domain";

// IPE-PLUGIN-001E editorial review domain - the pure contracts of the
// Editorial Issue Log and the review Checkpoints, shared by the workspace
// service and the plugin's tool arguments.

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const ISSUE = {
  category: "continuity",
  severity: "error",
  title: "แผลบนแก้มสลับข้าง",
  detail: "บทที่ 12 ระบุแผลซ้าย แต่บทที่ 14 เป็นขวา",
} as const;

describe("review vocabulary", () => {
  it("covers what an editorial review finds, including the discontinuity categories of the ticket", () => {
    for (const category of ["continuity", "structure", "character", "setting", "power_system", "plot", "consistency"]) {
      expect(EDITORIAL_REVIEW_CATEGORIES).toContain(category);
    }
    expect(EDITORIAL_REVIEW_STATUSES).toEqual(["open", "accepted", "fixed", "ignored"]);
    expect(DEFAULT_REVIEW_CHECKPOINT_KEY).toBe("default");
  });

  it("a category outside the taxonomy is rejected (never stored as free text)", () => {
    expect(ReviewIssueInputSchema.safeParse({ ...ISSUE, category: "vibes" }).success).toBe(false);
  });
});

describe("ReviewIssueAnchorSchema", () => {
  it("is optional everywhere (normalizeReviewIssue turns what was not given into null)", () => {
    expect(ReviewIssueAnchorSchema.parse({})).toEqual({});
    expect(normalizeReviewIssue({ ...ISSUE }).anchor).toEqual({
      packId: null,
      sourceTabId: null,
      chapterNumber: null,
      paragraphKey: null,
      paragraphFingerprint: null,
    });
    expect(ReviewIssueAnchorSchema.parse({ packId: 7, chapterNumber: " 12 " })).toEqual({ packId: 7, chapterNumber: "12" });
  });

  it("an anchor must be nested: a tab needs its pack, a paragraph its chapter, a fingerprint its paragraph", () => {
    const ok = (anchor: Record<string, unknown>) => ReviewIssueAnchorSchema.safeParse(anchor).success;
    expect(ok({ packId: 7, sourceTabId: "tab-1", paragraphKey: SHA_A, paragraphFingerprint: SHA_B })).toBe(true);
    expect(ok({ sourceTabId: "tab-1" })).toBe(false);
    expect(ok({ packId: 7, paragraphKey: SHA_A })).toBe(false);
    expect(ok({ packId: 7, sourceTabId: "tab-1", paragraphFingerprint: SHA_B })).toBe(false);
    // Fingerprints and keys are sha256 digests only.
    expect(ok({ packId: 7, sourceTabId: "tab-1", paragraphKey: "paragraph-3" })).toBe(false);
    expect(ok({ packId: 7, sourceTabId: "tab-1", paragraphKey: SHA_A.toUpperCase() })).toBe(false);
    expect(ok({ packId: 0, sourceTabId: "tab-1" })).toBe(false);
    expect(ok({ packId: 7, extra: true })).toBe(false);
  });
});

describe("ReviewIssueInputSchema", () => {
  it("accepts a novel-level issue with nothing but the finding", () => {
    const parsed = ReviewIssueInputSchema.parse(ISSUE);
    expect(parsed).toMatchObject({ ...ISSUE });
    expect(parsed.anchor).toBeUndefined();
    expect(parsed.evidence).toBeUndefined();
    expect(parsed.dedupeKey).toBeUndefined();
  });

  it("keeps evidence and dedupe keys bounded; a blank one means 'not given'", () => {
    const parsed = ReviewIssueInputSchema.parse({ ...ISSUE, evidence: "   ", dedupeKey: "  continuity:ch12:scar  " });
    expect(parsed.evidence).toBeNull();
    expect(parsed.dedupeKey).toBe("continuity:ch12:scar");
    expect(ReviewIssueInputSchema.safeParse({ ...ISSUE, evidence: "x".repeat(1001) }).success).toBe(false);
    expect(ReviewIssueInputSchema.safeParse({ ...ISSUE, detail: "x".repeat(4001) }).success).toBe(false);
    expect(ReviewIssueInputSchema.safeParse({ ...ISSUE, title: "x".repeat(256) }).success).toBe(false);
    expect(ReviewIssueInputSchema.safeParse({ ...ISSUE, title: "  " }).success).toBe(false);
    expect(ReviewIssueInputSchema.safeParse({ ...ISSUE, dedupeKey: "x".repeat(101) }).success).toBe(false);
  });

  it("ties an issue to a Story Standards rule and/or a checker finding by their stable keys", () => {
    const parsed = ReviewIssueInputSchema.parse({
      ...ISSUE,
      standardRuleId: "pov",
      checkerFindingKey: SHA_A,
    });
    expect(parsed).toMatchObject({ standardRuleId: "pov", checkerFindingKey: SHA_A });
    expect(ReviewIssueInputSchema.safeParse({ ...ISSUE, standardRuleId: "not a rule id" }).success).toBe(false);
    expect(ReviewIssueInputSchema.safeParse({ ...ISSUE, checkerFindingKey: "finding-7" }).success).toBe(false);
    expect(ReviewIssueInputSchema.safeParse({ ...ISSUE, status: "fixed" }).success).toBe(false);
    expect(ReviewIssueInputSchema.safeParse({ ...ISSUE, createdByUserId: 9 }).success).toBe(false);
  });
});

describe("normalizeReviewIssue + reviewIssuePayloadSha256", () => {
  it("the canonical form has every optional field as null", () => {
    expect(normalizeReviewIssue(ReviewIssueInputSchema.parse(ISSUE))).toEqual({
      category: "continuity",
      severity: "error",
      title: "แผลบนแก้มสลับข้าง",
      detail: "บทที่ 12 ระบุแผลซ้าย แต่บทที่ 14 เป็นขวา",
      evidence: null,
      standardRuleId: null,
      checkerFindingKey: null,
      dedupeKey: null,
      anchor: { packId: null, sourceTabId: null, chapterNumber: null, paragraphKey: null, paragraphFingerprint: null },
    });
  });

  it("the idempotency hash ignores 'omitted' vs 'null' and key order - it decides replay vs conflict", () => {
    const sparse = ReviewIssueInputSchema.parse(ISSUE);
    const explicit = ReviewIssueInputSchema.parse({
      detail: ISSUE.detail,
      title: ISSUE.title,
      severity: "error",
      category: "continuity",
      evidence: null,
      dedupeKey: null,
      standardRuleId: null,
      checkerFindingKey: null,
      anchor: {},
    });
    expect(reviewIssuePayloadSha256(explicit)).toBe(reviewIssuePayloadSha256(sparse));
    expect(reviewIssuePayloadSha256(sparse)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("any change to the finding is another payload", () => {
    const base = reviewIssuePayloadSha256(ReviewIssueInputSchema.parse(ISSUE));
    for (const changed of [
      { ...ISSUE, severity: "warning" },
      { ...ISSUE, title: "แผลบนแก้มสลับข้าง?" },
      { ...ISSUE, evidence: "แผลบนแก้มขวา" },
      { ...ISSUE, dedupeKey: "continuity:ch12:scar" },
      { ...ISSUE, anchor: { packId: 7 } },
      { ...ISSUE, anchor: { packId: 8 } },
      { ...ISSUE, standardRuleId: "pov" },
    ]) {
      expect(reviewIssuePayloadSha256(ReviewIssueInputSchema.parse(changed)), JSON.stringify(changed)).not.toBe(base);
    }
  });
});

describe("ReviewIssueStatusUpdateSchema", () => {
  it("needs the version and something to change", () => {
    expect(ReviewIssueStatusUpdateSchema.safeParse({ expectedVersion: 1 }).success).toBe(false);
    expect(ReviewIssueStatusUpdateSchema.safeParse({ status: "fixed" }).success).toBe(false);
    expect(ReviewIssueStatusUpdateSchema.safeParse({ expectedVersion: 1, status: "fixed" }).success).toBe(true);
    expect(ReviewIssueStatusUpdateSchema.safeParse({ expectedVersion: 1, note: "แก้ในบท 12 แล้ว" }).success).toBe(true);
    // Clearing the note is a change.
    expect(ReviewIssueStatusUpdateSchema.safeParse({ expectedVersion: 1, note: null }).success).toBe(true);
  });

  it("keeps the status vocabulary, bounds the note and closes the shape", () => {
    expect(ReviewIssueStatusUpdateSchema.safeParse({ expectedVersion: 1, status: "closed" }).success).toBe(false);
    expect(ReviewIssueStatusUpdateSchema.safeParse({ expectedVersion: 1, note: "x".repeat(2001) }).success).toBe(false);
    expect(ReviewIssueStatusUpdateSchema.safeParse({ expectedVersion: 0, status: "fixed" }).success).toBe(false);
    expect(ReviewIssueStatusUpdateSchema.safeParse({ expectedVersion: 1, status: "fixed", severity: "info" }).success).toBe(false);
    expect(hasIssueUpdateChange({})).toBe(false);
    expect(hasIssueUpdateChange({ note: null })).toBe(true);
  });
});

describe("ReviewCheckpointCursorSchema + ReviewCheckpointInputSchema", () => {
  it("the cursor is whatever the agent tracks - all fields optional, with bounded lists", () => {
    expect(ReviewCheckpointCursorSchema.parse({})).toEqual({});
    expect(
      ReviewCheckpointCursorSchema.parse({
        packId: 7,
        chapterId: 41,
        chapterNumber: "12",
        paragraphOrder: 14,
        reviewed: { packIds: [7], chapterNumbers: ["1", "2"] },
      })
    ).toEqual({
      packId: 7,
      chapterId: 41,
      chapterNumber: "12",
      paragraphOrder: 14,
      reviewed: { packIds: [7], chapterNumbers: ["1", "2"] },
    });
    expect(ReviewCheckpointCursorSchema.parse({ reviewed: {} })).toEqual({ reviewed: { packIds: [], chapterNumbers: [] } });
    expect(ReviewCheckpointCursorSchema.safeParse({ chapterNumber: 12 }).success).toBe(false);
    expect(ReviewCheckpointCursorSchema.safeParse({ paragraphOrder: -1 }).success).toBe(false);
    expect(ReviewCheckpointCursorSchema.safeParse({ reviewed: { packIds: [0] } }).success).toBe(false);
    expect(ReviewCheckpointCursorSchema.safeParse({ reviewed: { chapterNumbers: Array.from({ length: 501 }, () => "1") } }).success).toBe(false);
    expect(ReviewCheckpointCursorSchema.safeParse({ next: "x" }).success).toBe(false);
  });

  it("a checkpoint is addressed by an optional key and saved PUT-style", () => {
    const minimal = ReviewCheckpointInputSchema.parse({ cursor: {} });
    expect(minimal).toEqual({ cursor: {} });
    expect(minimal.checkpointKey).toBeUndefined();
    expect(minimal.notes).toBeUndefined();
    expect(minimal.expectedVersion).toBeUndefined();
    expect(ReviewCheckpointInputSchema.safeParse({ cursor: {}, checkpointKey: "pass-2", expectedVersion: 3, notes: "ถึงบท 12" }).success).toBe(true);
    expect(ReviewCheckpointInputSchema.safeParse({ cursor: {}, checkpointKey: null, expectedVersion: null, notes: null }).success).toBe(true);
    expect(ReviewCheckpointInputSchema.safeParse({ cursor: {}, checkpointKey: "bad key" }).success).toBe(false);
    expect(ReviewCheckpointInputSchema.safeParse({ cursor: {}, expectedVersion: 0 }).success).toBe(false);
    expect(ReviewCheckpointInputSchema.safeParse({ cursor: {}, notes: "x".repeat(20_001) }).success).toBe(false);
    // The cursor itself is mandatory - a checkpoint of nothing is not a checkpoint.
    expect(ReviewCheckpointInputSchema.safeParse({ notes: "x" }).success).toBe(false);
    expect(ReviewCheckpointInputSchema.safeParse({ cursor: {}, updatedByUserId: 9 }).success).toBe(false);
  });
});
