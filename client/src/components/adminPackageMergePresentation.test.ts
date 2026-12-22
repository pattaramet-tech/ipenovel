import { describe, expect, it } from "vitest";

/**
 * IPE-PACK-MERGE-01 - the decisions of the admin merge UI, outside React:
 * the two ids are explicit, the confirm is gated on the preview on screen,
 * and every server code has Thai text.
 */

import {
  ARCHIVED_SOURCE_EDIT_HINT,
  MERGE_TARGET_DELETE_HINT,
  buildMergeIndex,
  canConfirmMerge,
  compactList,
  headingRangeLabel,
  mergeBadgeText,
  mergeErrorMessage,
  mergeParticipationOf,
  mergeSelectionError,
  parseEpisodeId,
  priceLabel,
  reasonIsValid,
  type PackageMergePreviewView,
  type PackageMergeRecordView,
} from "./adminPackageMergePresentation";

const FINGERPRINT = "a".repeat(64);

function preview(overrides: Partial<PackageMergePreviewView> = {}): PackageMergePreviewView {
  return {
    fingerprint: FINGERPRINT,
    canMerge: true,
    confirmation: "MERGE_PACKAGE",
    blockers: [],
    warnings: [],
    source: { id: 10, novelId: 7, episodeNumber: "9451 - 9500", title: "9451 - 9500", price: "9999.00", isFree: false, isPublished: true, contentLength: 2400 },
    target: { id: 20, novelId: 7, episodeNumber: "451 - 500", title: "451 - 500", price: "30.00", isFree: false, isPublished: true, contentLength: 2400 },
    comparison: null,
    ownership: { source: { orders: 2, wallet: 1, gifts: 1, totalOwners: 4 }, target: { orders: 2, wallet: 0, gifts: 0, totalOwners: 2 }, overlap: 1, newRights: 3 },
    mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
    merges: { sourceActive: false, targetActive: false },
    ...overrides,
  };
}

describe("the two ids are explicit", () => {
  it("accepts a positive integer id and nothing else", () => {
    expect(parseEpisodeId("9451")).toBe(9451);
    expect(parseEpisodeId(" 451 ")).toBe(451);
    expect(parseEpisodeId("2147483647")).toBe(2147483647);
    for (const text of ["", "0", "-5", "4.5", "abc", "01", "99999999999", "2147483648", "1e3", "#10"]) {
      expect(parseEpisodeId(text), JSON.stringify(text)).toBeNull();
    }
  });

  it("says which id is missing or unusable, and refuses one package with itself", () => {
    expect(mergeSelectionError("", "")).toMatch(/ID ตอนของแพ็กต้นทาง/);
    expect(mergeSelectionError("10", "")).toMatch(/ID ตอนของแพ็กปลายทาง/);
    expect(mergeSelectionError("x", "20")).toMatch(/ID ตอนต้นทางไม่ถูกต้อง/);
    expect(mergeSelectionError("10", "0")).toMatch(/ID ตอนปลายทางไม่ถูกต้อง/);
    expect(mergeSelectionError("10", "10")).toMatch(/คนละตอนกัน/);
    expect(mergeSelectionError("10", "20")).toBeNull();
  });
});

describe("the confirm gate", () => {
  const ready = { preview: preview(), previewMatchesInputs: true, reason: "แพ็กซ้ำชื่อถูกต้องแล้ว", acknowledged: true, pending: false };

  it("is open for a mergeable preview of the ids on screen, with a reason and the acknowledgement", () => {
    expect(canConfirmMerge(ready)).toBe(true);
  });

  it("stays closed while anything is missing or the request is in flight", () => {
    expect(canConfirmMerge({ ...ready, preview: null })).toBe(false);
    expect(canConfirmMerge({ ...ready, preview: undefined })).toBe(false);
    expect(canConfirmMerge({ ...ready, acknowledged: false })).toBe(false);
    expect(canConfirmMerge({ ...ready, pending: true })).toBe(false);
    expect(canConfirmMerge({ ...ready, reason: "" })).toBe(false);
    expect(canConfirmMerge({ ...ready, reason: "   " })).toBe(false);
    expect(canConfirmMerge({ ...ready, reason: "x".repeat(1001) })).toBe(false);
    expect(canConfirmMerge({ ...ready, reason: "x".repeat(1000) })).toBe(true);
  });

  it("never confirms a preview that was computed for other ids", () => {
    expect(canConfirmMerge({ ...ready, previewMatchesInputs: false })).toBe(false);
  });

  it("stays closed for a refused, malformed or self-contradicting preview", () => {
    expect(canConfirmMerge({ ...ready, preview: preview({ canMerge: false }) })).toBe(false);
    expect(canConfirmMerge({ ...ready, preview: preview({ fingerprint: null }) })).toBe(false);
    expect(canConfirmMerge({ ...ready, preview: preview({ fingerprint: "NOT-A-SHA" }) })).toBe(false);
    const blocker = { code: "HEADING_MISMATCH", message: "หัวบทไม่ตรงกัน" };
    expect(canConfirmMerge({ ...ready, preview: preview({ canMerge: true, blockers: [blocker] }) })).toBe(false);
    expect(canConfirmMerge({ ...ready, preview: preview({ warnings: [blocker] }) })).toBe(true);
  });

  it("a reason is 1..1000 characters once trimmed", () => {
    expect(reasonIsValid(" เหตุผล ")).toBe(true);
    expect(reasonIsValid("")).toBe(false);
    expect(reasonIsValid(" ".repeat(5))).toBe(false);
  });
});

describe("what the server said, in Thai", () => {
  it("known codes get an explanation", () => {
    expect(mergeErrorMessage(new Error("PREVIEW_STALE"))).toMatch(/เปลี่ยนไปหลังตรวจตัวอย่าง/);
    expect(mergeErrorMessage(new Error("UNDO_UNSAFE"))).toMatch(/ยกเลิกการรวมไม่ได้/);
    expect(mergeErrorMessage(new Error("ACTOR_NOT_ADMIN"))).toMatch(/ผู้ดูแลระบบ/);
    expect(mergeErrorMessage(new Error("SOURCE_MISSING"))).toMatch(/ไม่พบแพ็กต้นทาง/);
  });

  it("an unknown code is shown, never swallowed", () => {
    expect(mergeErrorMessage(new Error("SOMETHING_NEW"))).toBe("ดำเนินการไม่สำเร็จ (SOMETHING_NEW)");
    expect(mergeErrorMessage(new Error(""))).toMatch(/ดำเนินการไม่สำเร็จ/);
    expect(mergeErrorMessage("PREVIEW_STALE")).toMatch(/เปลี่ยนไปหลังตรวจตัวอย่าง/);
    expect(mergeErrorMessage(undefined)).toMatch(/ดำเนินการไม่สำเร็จ/);
    // Not an Error and not a code: the generic text, as the rest of the page shows.
    expect(mergeErrorMessage({ message: "PREVIEW_STALE" })).toMatch(/ดำเนินการไม่สำเร็จ กรุณาลองใหม่/);
  });
});

describe("the merge history index", () => {
  const record = (id: number, status: "active" | "undone", sourceEpisodeId: number, targetEpisodeId: number): PackageMergeRecordView => ({
    id,
    novelId: 7,
    sourceEpisodeId,
    targetEpisodeId,
    status,
    sourceEpisodeNumber: "9451 - 9500",
    executedAt: "2026-12-22T10:00:00.000Z",
    undoneAt: null,
    mergedBy: { actorAdminId: 3, reason: "ซ้ำ", at: "2026-12-22T10:00:00.000Z" },
    undoneBy: null,
  });

  it("lists only live links: an undone merge leaves its packages ordinary again", () => {
    const index = buildMergeIndex([record(1, "active", 10, 20), record(2, "undone", 30, 20)]);
    expect(mergeParticipationOf(index, 10)).toMatchObject({ kind: "archived_source", record: { id: 1 } });
    expect(mergeParticipationOf(index, 20)).toMatchObject({ kind: "target", record: { id: 1 } });
    expect(mergeParticipationOf(index, 30)).toBeNull();
    expect(mergeParticipationOf(index, 99)).toBeNull();
    expect(mergeParticipationOf(buildMergeIndex(undefined), 10)).toBeNull();
  });

  it("gives each side its badge text", () => {
    const index = buildMergeIndex([record(1, "active", 10, 20)]);
    expect(mergeBadgeText(mergeParticipationOf(index, 10)!)).toContain("#20");
    expect(mergeBadgeText(mergeParticipationOf(index, 20)!)).toContain("#10");
    expect(ARCHIVED_SOURCE_EDIT_HINT).toMatch(/รวม/);
    expect(MERGE_TARGET_DELETE_HINT).toMatch(/ลบไม่ได้/);
  });
});

describe("labels", () => {
  it("names the first and last chapter of a run, and says when there is none", () => {
    expect(headingRangeLabel(3, [451, 452, 453])).toBe("บทที่ 451–453 (3 บท)");
    expect(headingRangeLabel(2, [500, 451])).toBe("บทที่ 500–451 (2 บท)");
    expect(headingRangeLabel(250, Array.from({ length: 200 }, (_, i) => 451 + i))).toBe("250 บท เริ่มจากบทที่ 451");
    expect(headingRangeLabel(0, [])).toBe("ไม่พบหัวบท");
  });

  it("shortens a long list instead of hiding it", () => {
    expect(compactList([1, 2, 3])).toBe("1, 2, 3");
    const listed = compactList(Array.from({ length: 15 }, (_, i) => 451 + i));
    expect(listed.startsWith("451, 452, 453")).toBe(true);
    expect(listed.endsWith("และอีก 3 บท")).toBe(true);
  });

  it("prices as the episodes table does", () => {
    expect(priceLabel("30.00", false)).toBe("฿30.00");
    expect(priceLabel("30.00", true)).toBe("ฟรี");
  });
});
