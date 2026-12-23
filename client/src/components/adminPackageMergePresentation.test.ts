import { describe, expect, it } from "vitest";

/**
 * IPE-PACK-MERGE-01/02 - the decisions of the admin merge UI, outside React:
 * the two ids are explicit, which package is kept is an explicit choice, the
 * confirm is gated on the direction and preview on screen plus every
 * affirmation the chapter coverage calls for, and every server code has Thai text.
 */

import {
  CONVERT_CONFIRMATION,
  COVERAGE_MODE_TEXT,
  COVERAGE_UNVERIFIED,
  MATCH_STATUS_TEXT,
  MERGE_CONFIRMATION,
  MERGE_DIALOG_CACHE_KEYS,
  MERGE_HISTORY_CACHE_KEYS,
  MERGE_READER_CACHE_KEYS,
  NO_ARCHIVE,
  ARCHIVED_SOURCE_EDIT_HINT,
  MERGE_TARGET_DELETE_HINT,
  archiveOf,
  archiveSummaryLines,
  buildMergeIndex,
  canConfirmConvert,
  canConfirmMerge,
  compactList,
  conversionNeeds,
  coverageMatchKind,
  coverageOf,
  headingRangeLabel,
  invalidateMergeCaches,
  isLegacyPrice,
  judgeCoverage,
  judgeDirection,
  mergeArchiveConsequences,
  mergeArchiveMode,
  mergeArchiveText,
  mergeBadgeText,
  mergeCoverageSummaryOf,
  mergeCoverageSummaryText,
  mergeErrorMessage,
  mergeParticipationOf,
  mergeSelectionError,
  mergeStatusBadgeText,
  mergeUndoConsequence,
  oldPackSignals,
  parseEpisodeId,
  priceLabel,
  reasonIsValid,
  recommendPrimary,
  blockerSuggestion,
  confirmationNeeds,
  unmetConfirmRequirements,
  unmetConvertRequirements,
  type ConfirmConvertGate,
  type ConfirmMergeGate,
  type MergeCoverageSummaryView,
  type PackageConversionPreviewView,
  type PackageCoverageMatchView,
  type PackageCoverageView,
  type PackageFactsView,
  type PackageMergePreviewView,
  type PackageMergeRecordView,
} from "./adminPackageMergePresentation";

/**
 * IPE-PACK-MERGE-01/02 - the decisions of the admin merge UI, outside React:
 * the two ids are explicit, which package is kept is an explicit choice, the
 * confirm is gated on the direction and preview on screen plus every
 * affirmation the chapter coverage calls for, and every server code has Thai text.
 * IPE-PACK-MERGE-03 - what removing the source says it does, how a soft merge
 * is converted, and what every completed action refreshes.
 */

const FINGERPRINT = "a".repeat(64);

const OLD: PackageFactsView = { id: 10, novelId: 7, episodeNumber: "9451 - 9500", title: "9451 - 9500", price: "9999.00", isFree: false, isPublished: true, contentLength: 2400 };
const NEW: PackageFactsView = { id: 20, novelId: 7, episodeNumber: "451 - 500", title: "451 - 500", price: "30.00", isFree: false, isPublished: true, contentLength: 2400 };

/** Fifty chapters, 451..500, every one the same in both packages. */
const NUMBERS = Array.from({ length: 50 }, (_, index) => String(451 + index));
const SAME: PackageCoverageView = {
  mode: "same",
  requiresExpansionConfirmation: false,
  requiresContentConfirmation: false,
  matches: NUMBERS.map((number) => ({ source: number, target: number, bodyEqual: true })),
  missing: [],
  extra: [],
};

function coverage(overrides: Partial<PackageCoverageView> = {}): PackageCoverageView {
  return { ...SAME, ...overrides };
}

function preview(overrides: Partial<PackageMergePreviewView> = {}): PackageMergePreviewView {
  return {
    fingerprint: FINGERPRINT,
    canMerge: true,
    confirmation: "MERGE_PACKAGE",
    blockers: [],
    warnings: [],
    source: OLD,
    target: NEW,
    coverage: SAME,
    comparison: null,
    ownership: { source: { orders: 2, wallet: 1, gifts: 1, totalOwners: 4 }, target: { orders: 2, wallet: 0, gifts: 0, totalOwners: 2 }, overlap: 1, newRights: 3 },
    mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
    merges: { sourceActive: false, targetActive: false },
    ...overrides,
  };
}

describe("the two ids are explicit, and neither is a role", () => {
  it("accepts a positive integer id and nothing else", () => {
    expect(parseEpisodeId("9451")).toBe(9451);
    expect(parseEpisodeId(" 451 ")).toBe(451);
    expect(parseEpisodeId("2147483647")).toBe(2147483647);
    for (const text of ["", "0", "-5", "4.5", "abc", "01", "99999999999", "2147483648", "1e3", "#10"]) {
      expect(parseEpisodeId(text), JSON.stringify(text)).toBeNull();
    }
  });

  it("says which id is missing or unusable, and refuses one package with itself", () => {
    expect(mergeSelectionError("", "")).toMatch(/ID ตอนของแพ็กแรก/);
    expect(mergeSelectionError("10", "")).toMatch(/ID ตอนของแพ็กที่สอง/);
    expect(mergeSelectionError("x", "20")).toMatch(/ID ตอนของแพ็กแรกไม่ถูกต้อง/);
    expect(mergeSelectionError("10", "0")).toMatch(/ID ตอนของแพ็กที่สองไม่ถูกต้อง/);
    expect(mergeSelectionError("10", "10")).toMatch(/คนละแพ็กกัน/);
    expect(mergeSelectionError("10", "20")).toBeNull();
  });

  it("never calls an input the source or the target: which package is kept is chosen on the cards", () => {
    for (const [first, second] of [["", ""], ["10", ""], ["x", "20"], ["10", "10"]] as const) {
      expect(mergeSelectionError(first, second)).not.toMatch(/ต้นทาง|ปลายทาง/);
    }
  });
});

describe("the confirm gate", () => {
  const ready: ConfirmMergeGate = {
    preview: preview(),
    previewMatchesInputs: true,
    primarySelected: true,
    reason: "แพ็กซ้ำชื่อถูกต้องแล้ว",
    acknowledged: true,
    confirmExpansion: false,
    confirmContentChange: false,
    pending: false,
  };

  it("is open for a mergeable preview of the direction chosen on screen, with a reason and the acknowledgement", () => {
    expect(canConfirmMerge(ready)).toBe(true);
    expect(unmetConfirmRequirements(ready)).toEqual([]);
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

  it("never confirms a preview that was computed for other ids, or without an explicit choice of the package to keep", () => {
    expect(canConfirmMerge({ ...ready, previewMatchesInputs: false })).toBe(false);
    expect(canConfirmMerge({ ...ready, primarySelected: false })).toBe(false);
    // Ticking the boxes of an unchosen pair affirms nothing.
    expect(canConfirmMerge({ ...ready, primarySelected: false, confirmExpansion: true, confirmContentChange: true })).toBe(false);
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

describe("the confirm gate and the chapter coverage", () => {
  const ready: ConfirmMergeGate = {
    preview: preview(),
    previewMatchesInputs: true,
    primarySelected: true,
    reason: "แพ็กซ้ำ",
    acknowledged: true,
    confirmExpansion: false,
    confirmContentChange: false,
    pending: false,
  };
  const withCoverage = (overrides: Partial<PackageCoverageView>, gate: Partial<ConfirmMergeGate> = {}) =>
    canConfirmMerge({ ...ready, ...gate, preview: preview({ coverage: coverage(overrides) }) });

  it("a preview without any coverage, or an unverified one, affirms nothing", () => {
    expect(canConfirmMerge({ ...ready, preview: preview({ coverage: null }) })).toBe(false);
    expect(canConfirmMerge({ ...ready, preview: { ...preview(), coverage: undefined } as unknown as PackageMergePreviewView })).toBe(false);
    expect(withCoverage({ mode: "unverified" })).toBe(false);
  });

  it("a missing chapter is never merged past, whatever is affirmed: the content affirmation is for edited prose, not for lost chapters", () => {
    const lost = coverage({ mode: "same", matches: SAME.matches.slice(1), missing: ["451"], requiresContentConfirmation: true });
    const affirmed = { confirmExpansion: true, confirmContentChange: true };
    expect(canConfirmMerge({ ...ready, ...affirmed, preview: preview({ coverage: lost }) })).toBe(false);
    // Not even when the server says the merge may run and asks for nothing.
    const silent = coverage({ mode: "same", matches: SAME.matches.slice(1), missing: ["451", "452"] });
    expect(canConfirmMerge({ ...ready, ...affirmed, preview: preview({ coverage: silent }) })).toBe(false);
    const unmet = unmetConfirmRequirements({ ...ready, preview: preview({ coverage: silent }) });
    expect(unmet.some((item) => /แพ็กหลักไม่มี 2 บท/.test(item) && /451, 452/.test(item))).toBe(true);
  });

  it("edited prose under the same chapter number needs its own affirmation", () => {
    const edited: PackageCoverageMatchView[] = [
      ...SAME.matches.slice(0, 49),
      { source: "500", target: "500", bodyEqual: false },
    ];
    const changed = coverage({ matches: edited, requiresContentConfirmation: true });
    expect(withCoverage({ matches: edited, requiresContentConfirmation: true })).toBe(false);
    expect(withCoverage({ matches: edited, requiresContentConfirmation: true }, { confirmContentChange: true })).toBe(true);
    // Edited prose alone never asks for the expansion affirmation.
    expect(withCoverage({ matches: edited, requiresContentConfirmation: true }, { confirmContentChange: true, confirmExpansion: false })).toBe(true);
    expect(unmetConfirmRequirements({ ...ready, preview: preview({ coverage: changed }) })).toContain("ยังไม่ได้ยืนยันว่าทราบว่าเนื้อหาบทถูกแก้ไข");
  });

  it("chapters the primary holds beyond the source need the expansion affirmation", () => {
    const expanded = coverage({ mode: "expanded", extra: ["501", "502"], requiresExpansionConfirmation: true });
    expect(withCoverage({ mode: "expanded", extra: ["501", "502"], requiresExpansionConfirmation: true })).toBe(false);
    expect(withCoverage({ mode: "expanded", extra: ["501", "502"], requiresExpansionConfirmation: true }, { confirmExpansion: true })).toBe(true);
    expect(unmetConfirmRequirements({ ...ready, preview: preview({ coverage: expanded }) })).toContain("ยังไม่ได้ยืนยันสิทธิ์อ่านบทเพิ่ม");
  });

  it("the server's flags decide too: what it asks for is asked of the administrator", () => {
    expect(withCoverage({ requiresExpansionConfirmation: true })).toBe(false);
    expect(withCoverage({ requiresExpansionConfirmation: true }, { confirmExpansion: true })).toBe(true);
    expect(withCoverage({ requiresContentConfirmation: true })).toBe(false);
    expect(withCoverage({ requiresContentConfirmation: true }, { confirmContentChange: true })).toBe(true);
  });

  it("a chapter carried under another number is the same chapter only with an identical body", () => {
    const renumbered: PackageCoverageMatchView[] = NUMBERS.map((number) => ({ source: String(Number(number) + 9000), target: number, bodyEqual: true }));
    expect(withCoverage({ mode: "renumbered", matches: renumbered })).toBe(true);
    const unproven = [...renumbered.slice(0, 49), { source: "9500", target: "500", bodyEqual: false }];
    expect(canConfirmMerge({
      ...ready,
      confirmExpansion: true,
      confirmContentChange: true,
      preview: preview({ coverage: coverage({ mode: "renumbered", matches: unproven, requiresContentConfirmation: true }) }),
    })).toBe(false);
  });

  it("the pairing is read by chapter number, whatever order the list arrives in", () => {
    const reversed = [...SAME.matches].reverse();
    expect(withCoverage({ matches: reversed })).toBe(true);
  });

  it("a pairing that crosses, or maps two chapters to one, proves nothing about what the readers keep", () => {
    const crossing: PackageCoverageMatchView[] = [
      { source: "451", target: "452", bodyEqual: true },
      { source: "452", target: "451", bodyEqual: true },
    ];
    expect(judgeCoverage(preview({ coverage: coverage({ mode: "renumbered", matches: crossing }) })).blocker).toMatch(/ไม่เรียงตามลำดับ/);
    const twice: PackageCoverageMatchView[] = [
      { source: "9451", target: "451", bodyEqual: true },
      { source: "9452", target: "451", bodyEqual: true },
    ];
    expect(judgeCoverage(preview({ coverage: coverage({ mode: "renumbered", matches: twice }) })).blocker).toMatch(/ไม่เรียงตามลำดับ/);
    expect(canConfirmMerge({ ...ready, confirmContentChange: true, confirmExpansion: true, preview: preview({ coverage: coverage({ matches: twice }) }) })).toBe(false);
  });

  it("a chapter number is a number: a zero-padded heading is the same chapter", () => {
    expect(coverageMatchKind({ source: "0451", target: "451", bodyEqual: false })).toBe("edited");
  });
});

describe("what the coverage means", () => {
  it("sorts each match by what it proves", () => {
    expect(coverageMatchKind({ source: "451", target: "451", bodyEqual: true })).toBe("identical");
    expect(coverageMatchKind({ source: "9451", target: "451", bodyEqual: true })).toBe("renumbered");
    expect(coverageMatchKind({ source: "451", target: "451", bodyEqual: false })).toBe("edited");
    expect(coverageMatchKind({ source: "9451", target: "451", bodyEqual: false })).toBe("unproven");
  });

  it("counts what the readers of the source will get, and says when nothing can be confirmed", () => {
    const verdict = judgeCoverage(preview({
      coverage: coverage({
        mode: "renumbered",
        matches: [
          { source: "9451", target: "451", bodyEqual: true },
          { source: "9452", target: "452", bodyEqual: true },
          { source: "9453", target: "453", bodyEqual: true },
          { source: "9454", target: "454", bodyEqual: false },
        ],
        missing: ["455"],
        extra: ["456"],
      }),
    }));
    expect(verdict.renumbered).toHaveLength(3);
    expect(verdict.unproven).toHaveLength(1);
    expect(verdict.extra).toEqual(["456"]);
    // A missing chapter is reported before any other doubt.
    expect(verdict.blocker).toMatch(/แพ็กหลักไม่มี 1 บท/);
    expect(verdict.blocker).toContain("455");

    expect(judgeCoverage(preview({ coverage: coverage({ mode: "unverified" }) })).blocker).toMatch(/ตรวจเทียบบทของสองแพ็กไม่ได้/);
    expect(judgeCoverage(preview({ coverage: null })).blocker).toMatch(/ยังไม่มีผลการตรวจเทียบบท/);
    expect(judgeCoverage(undefined).blocker).toMatch(/ยังไม่มีผลการตรวจเทียบบท/);
    expect(judgeCoverage(preview()).blocker).toBeNull();
  });

  it("a chapter under another number with another body is refused on its own", () => {
    const verdict = judgeCoverage(preview({
      coverage: coverage({ mode: "renumbered", matches: [{ source: "9451", target: "451", bodyEqual: false }] }),
    }));
    expect(verdict.blocker).toMatch(/คนละเลขบทโดยเนื้อหาไม่ตรงกัน/);
    expect(verdict.blocker).toContain("9451");
  });

  it("reads the coverage off the preview, and none off a preview that has none", () => {
    expect(coverageOf(preview())).toBe(SAME);
    expect(coverageOf(preview({ coverage: null }))).toBeNull();
    expect(coverageOf(undefined)).toBeNull();
  });

  it("asks for what the server asks, and for what the chapters themselves show - and for nothing on a direction that cannot run", () => {
    expect(confirmationNeeds(judgeCoverage(preview()))).toEqual({ expansion: false, content: false });
    expect(confirmationNeeds(judgeCoverage(preview({ coverage: coverage({ extra: ["501"] }) })))).toEqual({ expansion: true, content: false });
    expect(confirmationNeeds(judgeCoverage(preview({ coverage: coverage({ matches: [{ source: "451", target: "451", bodyEqual: false }] }) })))).toEqual({ expansion: false, content: true });
    expect(confirmationNeeds(judgeCoverage(preview({ coverage: coverage({ requiresExpansionConfirmation: true, requiresContentConfirmation: true }) })))).toEqual({ expansion: true, content: true });
    // An affirmation is for edited prose and extra chapters, never a way past a chapter readers would lose.
    const lost = coverage({ missing: ["451"], requiresExpansionConfirmation: true, requiresContentConfirmation: true });
    expect(confirmationNeeds(judgeCoverage(preview({ coverage: lost })))).toEqual({ expansion: false, content: false });
  });

  it("gives every mode and every kind its Thai text", () => {
    expect(Object.keys(COVERAGE_MODE_TEXT).sort()).toEqual(["expanded", "renumbered", "same", "unverified"]);
    expect(Object.keys(MATCH_STATUS_TEXT).sort()).toEqual(["edited", "identical", "renumbered", "unproven"]);
  });
});

describe("which package to keep", () => {
  const runs = (id: number, counterpart: PackageFactsView | null, counterpartLabelMatches: boolean | null = true) => ({
    id,
    verdict: judgeDirection(preview()),
    counterpart,
    counterpartLabelMatches,
  });
  const blocked = (id: number, counterpart: PackageFactsView | null) => ({
    id,
    verdict: judgeDirection(preview({ canMerge: false, blockers: [{ code: "PENDING_ORDERS", message: "มีคำสั่งซื้อค้าง" }] })),
    counterpart,
    counterpartLabelMatches: null,
  });

  it("never recommends a blocked direction or a legacy pack over a blocked live pack", () => {
    const recommendation = recommendPrimary(blocked(OLD.id, NEW), runs(NEW.id, OLD));
    expect(recommendation?.primaryId).toBe(20);
    expect(recommendation?.reasons.join(" ")).toContain("#10");
    expect(recommendPrimary(runs(OLD.id, NEW), blocked(NEW.id, OLD))).toBeNull();
    expect(recommendPrimary(blocked(NEW.id, OLD), runs(OLD.id, NEW))).toBeNull();
    for (const price of ["99999.00", "99999999", "฿99,999.00"]) {
      const legacy = { ...OLD, price, episodeNumber: "x101 - x150" };
      expect(recommendPrimary(runs(OLD.id, NEW), runs(NEW.id, legacy))?.primaryId).toBe(20);
      expect(recommendPrimary(runs(OLD.id, NEW), blocked(NEW.id, legacy))).toBeNull();
    }
    for (const price of ["10000", "9999.50", "999", "A99999", "-99999"]) {
      expect(isLegacyPrice(price, false)).toBe(false);
    }
  });

  it("of two directions that run, keeps the package whose counterpart looks like the old duplicate", () => {
    const byPrice = recommendPrimary(runs(OLD.id, NEW), runs(NEW.id, OLD));
    expect(byPrice?.primaryId).toBe(20);
    expect(byPrice?.reasons.join(" ")).toMatch(/#10 ราคา ฿9999\.00 อาจเป็นราคาแพ็กเก่า/);

    // Neither priced as a legacy pack: only the label tells them apart.
    const relabelled = { ...NEW, price: "40.00" };
    const pristine = { ...OLD, price: "40.00" };
    const byLabel = recommendPrimary(runs(OLD.id, relabelled, false), runs(NEW.id, pristine, true));
    expect(byLabel?.primaryId).toBe(10);
    expect(byLabel?.reasons.join(" ")).toContain("เลขตอนไม่ตรงกับบทจริงในเนื้อหา");
  });

  it("highlights neither when nothing tells the two apart, or when neither runs", () => {
    const plain: PackageFactsView = { ...NEW, id: 30, episodeNumber: "501 - 550", title: "501 - 550" };
    expect(recommendPrimary(runs(NEW.id, plain), runs(plain.id, NEW))).toBeNull();
    expect(recommendPrimary(blocked(OLD.id, NEW), blocked(NEW.id, OLD))).toBeNull();
    // Both look old to the same degree: no guess.
    const anotherOld = { ...OLD, id: 30 };
    expect(recommendPrimary(runs(OLD.id, anotherOld), runs(anotherOld.id, OLD))).toBeNull();
  });

  it("the legacy price is a hint about the OLD package, never a rule about the merge", () => {
    expect(isLegacyPrice("9999.00", false)).toBe(true);
    expect(isLegacyPrice("9999", false)).toBe(true);
    expect(isLegacyPrice("30.00", false)).toBe(false);
    expect(isLegacyPrice("9999.00", true)).toBe(false);
    expect(oldPackSignals(OLD, false)).toHaveLength(2);
    expect(oldPackSignals(NEW, true)).toEqual([]);
  });
});

describe("the verdict of a direction", () => {
  it("is what the server said, plus the client's own reading of the coverage", () => {
    expect(judgeDirection(undefined, { loading: true, error: false })).toEqual({ status: "loading", blockers: [] });
    expect(judgeDirection(preview(), { loading: false, error: true })).toEqual({ status: "error", blockers: [] });
    expect(judgeDirection(preview()).status).toBe("mergeable");

    const blocker = { code: "PENDING_ORDERS", message: "มีคำสั่งซื้อค้าง" };
    const refused = judgeDirection(preview({ canMerge: false, blockers: [blocker] }));
    expect(refused.status).toBe("blocked");
    expect(refused.blockers).toEqual([blocker]);

    // The server allows it, but a chapter of the source is not covered.
    const uncovered = judgeDirection(preview({ coverage: coverage({ mode: "unverified", matches: [], missing: ["451"] }) }));
    expect(uncovered.status).toBe("blocked");
    expect(uncovered.blockers.map((item) => item.code)).toEqual([COVERAGE_UNVERIFIED]);
    // canMerge false with no blocker listed is still not a merge.
    expect(judgeDirection(preview({ canMerge: false })).status).toBe("blocked");
  });

  it("never repeats the server: when it already refused the coverage, its precise reason stands alone", () => {
    const headingMismatch = { code: "HEADING_MISMATCH", message: "แพ็กปลายทางไม่มีบทที่ 500 ของแพ็กต้นทาง - ไม่พบเนื้อหาของบทเหล่านี้ในปลายทางเลย ผู้ซื้อต้นทางจะสูญเสียบทเหล่านี้ จึงรวมไม่ได้" };
    const refused = preview({
      canMerge: false,
      blockers: [headingMismatch],
      coverage: coverage({ mode: "unverified", matches: SAME.matches.slice(0, 49), missing: ["500"] }),
    });
    expect(judgeDirection(refused).blockers).toEqual([headingMismatch]);
    const gate: ConfirmMergeGate = {
      preview: refused, previewMatchesInputs: true, primarySelected: true, reason: "แพ็กซ้ำ",
      acknowledged: true, confirmExpansion: true, confirmContentChange: true, pending: false,
    };
    expect(canConfirmMerge(gate)).toBe(false);
    expect(unmetConfirmRequirements(gate).filter((item) => /แพ็กหลักไม่มี|ตรวจเทียบบท/.test(item))).toEqual([]);
  });

  it("tells the administrator what to do about a known blocker, and admits the ones it does not know", () => {
    expect(blockerSuggestion("PENDING_ORDERS")).toMatch(/อนุมัติหรือยกเลิกคำสั่งซื้อ/);
    expect(blockerSuggestion("TARGET_LABEL_MISMATCH")).toMatch(/เลือกอีกแพ็กเป็นแพ็กหลัก/);
    expect(blockerSuggestion("HEADING_MISMATCH")).toMatch(/ครบทุกบท/);
    expect(blockerSuggestion("EMPTY_SOURCE_CHAPTER")).toMatch(/บทที่ว่าง/);
    expect(blockerSuggestion(COVERAGE_UNVERIFIED)).toMatch(/ครบทุกบท/);
    expect(blockerSuggestion("SOMETHING_NEW")).toBeNull();
  });
});

describe("what the server said, in Thai", () => {
  it("known codes get an explanation", () => {
    expect(mergeErrorMessage(new Error("PREVIEW_STALE"))).toMatch(/เปลี่ยนไปหลังตรวจตัวอย่าง/);
    expect(mergeErrorMessage(new Error("UNDO_UNSAFE"))).toMatch(/ยกเลิกการรวมไม่ได้/);
    expect(mergeErrorMessage(new Error("ACTOR_NOT_ADMIN"))).toMatch(/ผู้ดูแลระบบ/);
    expect(mergeErrorMessage(new Error("SOURCE_MISSING"))).toMatch(/ไม่พบแพ็กต้นทาง/);
    expect(mergeErrorMessage(new Error("EXPANSION_CONFIRMATION_REQUIRED"))).toMatch(/สิทธิ์อ่านบทเพิ่ม/);
    expect(mergeErrorMessage(new Error("CONTENT_CONFIRMATION_REQUIRED"))).toMatch(/เนื้อหาบทถูกแก้ไข/);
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

  it("says how a record's chapters were proven and what was affirmed about them", () => {
    const summary = { mode: "renumbered", pairedChapters: 50, extraChapters: 20, changedChapters: ["500"], changedCount: 1 };
    expect(mergeCoverageSummaryOf({ ...record(1, "active", 10, 20), executedSummary: { coverage: summary } })).toEqual(summary);
    expect(mergeCoverageSummaryText(summary as MergeCoverageSummaryView, { expansion: true, contentChange: false })).toBe(
      "เลขบทต่างกันแต่เนื้อหาบทเหมือนกันทุกบท · จับคู่ 50 บท · บทเพิ่ม 20 บท · เนื้อหาแก้ไข 1 บท · ยืนยันเพิ่ม: สิทธิ์อ่านบทเพิ่ม"
    );
    expect(mergeCoverageSummaryText(summary as MergeCoverageSummaryView, { expansion: true, contentChange: true })).toMatch(/ยืนยันเพิ่ม: สิทธิ์อ่านบทเพิ่ม, เนื้อหาบทถูกแก้ไข$/);
    expect(mergeCoverageSummaryText(summary as MergeCoverageSummaryView, { expansion: false, contentChange: false })).not.toMatch(/ยืนยันเพิ่ม/);
  });

  it("reads a record merged before the coverage existed, or an unreadable summary, as having none", () => {
    expect(mergeCoverageSummaryOf(record(1, "active", 10, 20))).toBeNull();
    expect(mergeCoverageSummaryOf({ ...record(1, "active", 10, 20), executedSummary: { coverage: null } })).toBeNull();
    expect(mergeCoverageSummaryOf({ ...record(1, "active", 10, 20), executedSummary: { coverage: "renumbered" } })).toBeNull();
    expect(mergeCoverageSummaryOf({ ...record(1, "active", 10, 20), executedSummary: { coverage: { mode: "mystery" } } })).toBeNull();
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

/**
 * IPE-PACK-MERGE-03 - the physical archive: what the dialog must say before it
 * may be confirmed, how a soft merge is converted, and what is refreshed.
 */
describe("IPE-PACK-MERGE-03 - what confirming a merge says it does", () => {
  const consequences = (overrides: Partial<Parameters<typeof mergeArchiveConsequences>[0]> = {}) =>
    mergeArchiveConsequences({
      sourceId: 10,
      targetId: 20,
      sourceEpisodeNumber: "9451 - 9500",
      targetEpisodeNumber: "451 - 500",
      archive: NO_ARCHIVE,
      newRights: 3,
      overlap: 1,
      expansion: null,
      content: null,
      ...overrides,
    });

  it("says the source row is removed - not hidden, not left as a Draft - and that every column is kept for recovery", () => {
    const lines = consequences();
    expect(lines[0]).toMatch(/แพ็กต้นทาง #10 “9451 - 9500” จะถูกลบออกจากรายการตอนทั้งแถว \(ไม่เหลือเป็น Draft\)/);
    expect(lines[0]).toMatch(/เก็บสำเนาทุกช่อง/);
    expect(lines.join("\n")).not.toMatch(/ไม่ถูกลบ/);
    expect(lines.join("\n")).not.toMatch(/ปลดออกจากการขาย/);
  });

  it("counts who gains the right, says the overlap gains nothing, and promises the receipts keep the original item", () => {
    const lines = consequences();
    expect(lines[1]).toMatch(/ผู้อ่านที่ถือสิทธิ์แพ็กต้นทาง 3 คน จะได้สิทธิ์อ่านแพ็กหลัก #20 “451 - 500” เป็นสิทธิ์ถาวร/);
    expect(lines[1]).toMatch(/ไม่ถูกตัดเงินซ้ำ/);
    expect(lines[2]).toBe("ผู้อ่านที่ถือสิทธิ์ทั้งสองแพ็กอยู่แล้ว 1 คน ไม่ได้สิทธิ์เพิ่ม");
    expect(lines[3]).toMatch(/ใบเสร็จและประวัติการสั่งซื้อเดิมยังแสดงชื่อ เลขตอน และยอดเงินของแพ็กต้นทาง/);
    expect(lines[4]).toMatch(/ไม่มีการขายใหม่/);
    expect(lines[4]).toMatch(/รายได้ผู้เขียน/);
    // A merge with nothing extra to state ends on how to get back.
    expect(lines).toHaveLength(6);
    expect(lines[5]).toMatch(/ย้อนกลับได้จากประวัติการรวมแพ็ก/);
  });

  it("adds a line only for what is true of this merge: mappings removed, extra chapters, edited prose", () => {
    const lines = consequences({
      archive: { mappingsRemoved: 12, stageRows: 0, publishRunRows: 0 },
      expansion: { chapters: 15 },
      content: { chapters: 2 },
    });
    expect(lines).toHaveLength(9);
    expect(lines[5]).toMatch(/การผูกบทเข้าแพ็กของต้นทาง 12 แถวถูกลบไปด้วย/);
    expect(lines[6]).toMatch(/แพ็กหลักมีบทเพิ่ม 15 บท/);
    expect(lines[7]).toMatch(/2 บทมีเนื้อหาต่างจากที่ผู้อ่านเคยอ่าน/);
    expect(lines[8]).toMatch(/ย้อนกลับได้จากประวัติการรวมแพ็ก/);
  });

  it("reads the archive facts off a preview, and none off a preview that carries none", () => {
    expect(archiveOf(preview())).toEqual(NO_ARCHIVE);
    expect(archiveOf(preview({ archive: { mappingsRemoved: 2, stageRows: 1, publishRunRows: 0 } }))).toEqual({ mappingsRemoved: 2, stageRows: 1, publishRunRows: 0 });
    expect(archiveOf(preview({ archive: null }))).toEqual(NO_ARCHIVE);
    expect(archiveOf(null)).toEqual(NO_ARCHIVE);
  });

  it("states the mappings that go with the row, and whether Writer Studio still names the package", () => {
    expect(archiveSummaryLines(NO_ARCHIVE)).toEqual([
      "การผูกบทเข้าแพ็กของต้นทางที่จะลบไปด้วย: 0 แถว (บันทึกไว้ และคืนกลับเมื่อยกเลิก)",
      "Writer Studio ไม่ได้อ้างถึงแพ็กต้นทาง (ไม่มีรายการเวทีบรรณาธิการหรือรายการในรอบเผยแพร่)",
    ]);
    const [mappings, studio] = archiveSummaryLines({ mappingsRemoved: 4, stageRows: 2, publishRunRows: 1 });
    expect(mappings).toMatch(/4 แถว/);
    expect(studio).toMatch(/รายการเวทีบรรณาธิการ 2 · รายการในรอบเผยแพร่ 1/);
    expect(studio).toMatch(/ลบแถวไม่ได้จนกว่าจะไม่มีการอ้างถึง/);
  });

  it("names the new blocker and every new refusal, and says what to do about it", () => {
    expect(blockerSuggestion("SOURCE_IN_EDITORIAL_FLOW")).toMatch(/Writer Studio/);
    expect(blockerSuggestion("SOURCE_CHANGED_SINCE_MERGE")).toMatch(/ยกเลิกการรวมเดิม/);
    expect(mergeErrorMessage(new Error("SOURCE_IN_EDITORIAL_FLOW"))).toMatch(/ลบแถวออกจากรายการตอนไม่ได้/);
    expect(mergeErrorMessage(new Error("UNDO_SNAPSHOT_DAMAGED"))).toMatch(/กู้คืนแพ็กไม่ได้/);
    expect(mergeErrorMessage(new Error("UNDO_ID_REUSED"))).toMatch(/เลข ID เดิม/);
    expect(mergeErrorMessage(new Error("UNDO_LABEL_REUSED"))).toMatch(/เลขตอนเดิม/);
    expect(mergeErrorMessage(new Error("UNDO_DEPENDENTS_REUSED"))).toMatch(/ผูกบทเข้าแพ็ก/);
    expect(mergeErrorMessage(new Error("SOURCE_SNAPSHOT_UNAVAILABLE"))).toMatch(/ไม่มีการลบอะไร/);
    // The two confirmations are different actions with different literals.
    expect(CONVERT_CONFIRMATION).not.toBe(MERGE_CONFIRMATION);
    expect(CONVERT_CONFIRMATION).toBe("CONVERT_PACKAGE_MERGE");
  });
});

describe("IPE-PACK-MERGE-03 - how a record reads", () => {
  const record = (overrides: Partial<PackageMergeRecordView> = {}): PackageMergeRecordView => ({
    id: 1,
    novelId: 7,
    sourceEpisodeId: 10,
    targetEpisodeId: 20,
    status: "active",
    sourceEpisodeNumber: "9451 - 9500",
    executedAt: "2026-12-22T10:00:00.000Z",
    undoneAt: null,
    mergedBy: { actorAdminId: 3, reason: "ซ้ำ", at: "2026-12-22T10:00:00.000Z" },
    undoneBy: null,
    ...overrides,
  });

  it("an archived record is named as removed, with its rights counted; a soft one reads as before", () => {
    expect(mergeArchiveMode(record())).toBe("soft");
    expect(mergeArchiveMode(record({ archived: false }))).toBe("soft");
    expect(mergeArchiveMode(record({ archived: true }))).toBe("archived");
    expect(mergeStatusBadgeText(record())).toBe("กำลังใช้งาน");
    expect(mergeStatusBadgeText(record({ archived: true }))).toBe("เก็บถาวรแล้ว");
    expect(mergeStatusBadgeText(record({ archived: true, status: "undone" }))).toBe("ยกเลิกแล้ว");
    expect(mergeArchiveText(record({ archived: true, transferGrants: 12 }))).toBe("เก็บถาวรแล้ว (ลบออกจากรายการตอน · สิทธิ์ถ่ายโอน 12 รายการ)");
    expect(mergeArchiveText(record({ archived: true }))).toMatch(/สิทธิ์ถ่ายโอน 0 รายการ/);
    expect(mergeArchiveText(record())).toBe("กำลังใช้งาน");
    expect(mergeArchiveText(record({ status: "undone" }))).toBe("ยกเลิกแล้ว");
  });

  it("undo states the same consequence for both, and adds where an archived package comes back from", () => {
    const base = "แพ็ก #10 จะกลับมาขายได้อีกครั้ง และผู้อ่านที่ได้สิทธิ์แพ็ก #20 จากการรวมนี้จะเสียสิทธิ์นั้น";
    expect(mergeUndoConsequence(record())).toBe(base);
    const archived = mergeUndoConsequence(record({ archived: true, sourceTitle: "ฉบับเก่า" }));
    expect(archived.startsWith(base)).toBe(true);
    expect(archived).toMatch(/กลับมาจากสำเนาที่เก็บไว้ในชื่อ “ฉบับเก่า” ด้วยเลขตอนและไฟล์เดิม/);
    expect(archived).toMatch(/ผู้ที่ซื้อแพ็กปลายทางเองจะยังอ่านได้ตามเดิม/);
    // Without a title, the label stands in - never an empty name.
    expect(mergeUndoConsequence(record({ archived: true }))).toMatch(/ชื่อ “9451 - 9500”/);
  });

  it("a target's badge says whether its source was removed or only taken off sale", () => {
    const index = buildMergeIndex([record({ archived: true })]);
    expect(mergeBadgeText(mergeParticipationOf(index, 10)!)).toBe("รวมเข้า #20 แล้ว (ลบออกจากรายการตอน)");
    expect(mergeBadgeText(mergeParticipationOf(buildMergeIndex([record()]), 10)!)).toBe("รวมเข้า #20 แล้ว (ปลดจากการขาย)");
  });
});

describe("IPE-PACK-MERGE-03 - the conversion gate", () => {
  const softSource: PackageFactsView = { ...OLD, isPublished: false };
  const conversion = (overrides: Partial<PackageConversionPreviewView> = {}): PackageConversionPreviewView => ({
    fingerprint: FINGERPRINT,
    canConvert: true,
    alreadyArchived: false,
    confirmation: "CONVERT_PACKAGE_MERGE",
    blockers: [],
    warnings: [],
    source: softSource,
    target: NEW,
    coverage: SAME,
    ownership: { source: { orders: 2, wallet: 1, gifts: 1, totalOwners: 4 }, target: { orders: 2, wallet: 0, gifts: 0, totalOwners: 2 }, overlap: 1, newRights: 3 },
    mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
    archive: NO_ARCHIVE,
    ...overrides,
  });
  const gate = (overrides: Partial<ConfirmConvertGate> = {}): ConfirmConvertGate => ({
    preview: conversion(),
    previewMatchesRecord: true,
    reason: "ลบ Draft ที่ค้าง",
    acknowledged: true,
    confirmExpansion: false,
    confirmContentChange: false,
    pending: false,
    ...overrides,
  });

  it("is open only for a convertible preview of the record on screen, with a reason and the acknowledgement", () => {
    expect(canConfirmConvert(gate())).toBe(true);
    expect(unmetConvertRequirements(gate())).toEqual([]);
    expect(unmetConvertRequirements(gate({ preview: null }))).toEqual(["ยังไม่มีผลการตรวจการเก็บถาวร"]);
    expect(unmetConvertRequirements(gate({ previewMatchesRecord: false }))).toContain("ผลการตรวจยังไม่ตรงกับรายการที่เลือก");
    expect(unmetConvertRequirements(gate({ acknowledged: false }))).toContain("ยังไม่ติ๊กยืนยันว่าเข้าใจผลของการเก็บถาวร");
    expect(unmetConvertRequirements(gate({ reason: "  " }))).toContain("ยังไม่ได้กรอกเหตุผล");
    expect(unmetConvertRequirements(gate({ pending: true }))).toContain("กำลังดำเนินการ…");
  });

  it("stays closed for a refused, stale-looking or already archived preview", () => {
    expect(unmetConvertRequirements(gate({ preview: conversion({ canConvert: false, blockers: [{ code: "SOURCE_IN_EDITORIAL_FLOW", message: "…" }] }) }))).toContain("ยังมีเหตุที่เก็บถาวรไม่ได้ (ดูด้านบน)");
    expect(unmetConvertRequirements(gate({ preview: conversion({ fingerprint: "short" }) }))).toContain("ผลการตรวจไม่สมบูรณ์ กรุณาตรวจใหม่");
    expect(unmetConvertRequirements(gate({ preview: conversion({ fingerprint: null }) }))).toContain("ผลการตรวจไม่สมบูรณ์ กรุณาตรวจใหม่");
    expect(unmetConvertRequirements(gate({ preview: conversion({ alreadyArchived: true, canConvert: false, fingerprint: null }) }))).toContain("รายการนี้ถูกเก็บถาวรไปแล้ว");
    for (const broken of [
      conversion({ coverage: null }),
      conversion({ coverage: coverage({ mode: "unverified" }) }),
      conversion({ coverage: coverage({ missing: ["500"] }) }),
    ]) {
      expect(canConfirmConvert(gate({ preview: broken }))).toBe(false);
    }
  });

  it("asks for the affirmations the coverage calls for - the chapters are proven again, never on the merge's old proof", () => {
    const expansion = coverage({ mode: "expanded", requiresExpansionConfirmation: true, extra: ["501"] });
    const edited = coverage({ requiresContentConfirmation: true, matches: SAME.matches.map((match, index) => (index === 0 ? { ...match, bodyEqual: false } : match)) });
    expect(conversionNeeds(conversion())).toEqual({ expansion: false, content: false });
    expect(conversionNeeds(conversion({ coverage: expansion }))).toEqual({ expansion: true, content: false });
    expect(conversionNeeds(conversion({ coverage: edited }))).toEqual({ expansion: false, content: true });
    expect(unmetConvertRequirements(gate({ preview: conversion({ coverage: expansion }) }))).toEqual(["ยังไม่ได้ยืนยันสิทธิ์อ่านบทเพิ่ม"]);
    expect(unmetConvertRequirements(gate({ preview: conversion({ coverage: edited }) }))).toEqual(["ยังไม่ยืนยันว่าทราบว่าเนื้อหาบทถูกแก้ไข"]);
    expect(canConfirmConvert(gate({ preview: conversion({ coverage: expansion }), confirmExpansion: true }))).toBe(true);
    // One affirmation never stands in for the other.
    expect(canConfirmConvert(gate({ preview: conversion({ coverage: expansion }), confirmContentChange: true }))).toBe(false);
    expect(conversionNeeds(null)).toEqual({ expansion: false, content: false });
  });
});

describe("IPE-PACK-MERGE-03 - what a completed merge refreshes", () => {
  function utils(keys: string[]) {
    const refreshed: string[] = [];
    const root: any = {};
    for (const key of keys) {
      const parts = key.split(".");
      let node = root;
      parts.slice(0, -1).forEach((part) => { node[part] ??= {}; node = node[part]; });
      node[parts.at(-1)!] = { invalidate: async () => { refreshed.push(key); } };
    }
    return { root, refreshed };
  }

  it("refreshes the episode list, the merge history and the novel counts, then every reader-side list, in order", async () => {
    const { root, refreshed } = utils([...MERGE_DIALOG_CACHE_KEYS, ...MERGE_READER_CACHE_KEYS]);
    await invalidateMergeCaches(root, [...MERGE_DIALOG_CACHE_KEYS, ...MERGE_READER_CACHE_KEYS]);
    expect(refreshed[0]).toBe("admin.episodes.list");
    expect(refreshed.indexOf("admin.packageMerge.history")).toBeGreaterThan(refreshed.indexOf("admin.episodes.list"));
    expect(refreshed.indexOf("admin.novels.managementPage")).toBeGreaterThan(refreshed.indexOf("admin.packageMerge.history"));
    expect(refreshed.slice(3)).toEqual([...MERGE_READER_CACHE_KEYS]);
    expect(refreshed).toContain("reader.myLibrary");
    expect(refreshed).toContain("orders.detail");
    expect(refreshed).toContain("novels.episodes");
  });

  it("from the history list, the merge history is refreshed first", () => {
    expect(MERGE_HISTORY_CACHE_KEYS[0]).toBe("admin.packageMerge.history");
    expect([...MERGE_HISTORY_CACHE_KEYS].sort()).toEqual([...MERGE_DIALOG_CACHE_KEYS].sort());
  });

  it("skips a procedure a caller's tree does not hold, and never throws on it", async () => {
    const { root, refreshed } = utils(["admin.episodes.list"]);
    await expect(invalidateMergeCaches(root, [...MERGE_DIALOG_CACHE_KEYS, ...MERGE_READER_CACHE_KEYS])).resolves.toBeUndefined();
    expect(refreshed).toEqual(["admin.episodes.list"]);
    await expect(invalidateMergeCaches(undefined, ["admin.episodes.list"])).resolves.toBeUndefined();
    await expect(invalidateMergeCaches({ admin: { episodes: {} } }, ["admin.episodes.list"])).resolves.toBeUndefined();
  });
});
