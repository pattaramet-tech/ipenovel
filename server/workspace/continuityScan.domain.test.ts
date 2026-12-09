import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { EditorialFullCheckerFinding } from "./editorialFullChecker.domain";
import type { EditorialStructuralAnomaly } from "./editorialStructuralAnomaly.domain";
import {
  EDITORIAL_CONTINUITY_SCAN_VERSION,
  analyzeChapterContinuity,
  continuityFindingsFromEngine,
  continuityPackRange,
  mergeContinuityFindings,
  orderContinuityPacks,
  summarizeContinuityFindings,
  type ContinuityChapterInput,
  type ContinuityFinding,
  type ContinuityPackInput,
} from "./continuityScan.domain";

// IPE-PLUGIN-001E continuity scan domain - the text-free chapter-sequence
// analysis: duplicate / missing / out-of-order (บทสลับ) chapter numbers,
// pack ranges that overlap or leave a gap, identical chapters, and chapters
// that look truncated.

const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

const DEFAULT_PARAGRAPHS = 40;

/**
 * The chapter tabs of ONE pack, in reading order (tabOrder 1..n). Unless
 * overridden, a chapter's text digest derives from its number and pack, so
 * only chapters built with the same digest count as identical text.
 */
function sequence(
  numbers: Array<number | null>,
  options: { packId?: number; paragraphCount?: (number: number | null, index: number) => number } = {}
): ContinuityChapterInput[] {
  const packId = options.packId ?? 1;
  return numbers.map((number, index) => ({
    chapterId: 2000 + packId * 100 + index,
    packId,
    tabOrder: index + 1,
    sourceTabId: `p${packId}-tab-${index + 1}`,
    title: number === null ? "บทใหม่" : `บทที่ ${number}`,
    chapterNumber: number === null ? null : String(number),
    chapterTitle: number === null ? null : `บทที่ ${number}`,
    paragraphCount: options.paragraphCount ? options.paragraphCount(number, index) : DEFAULT_PARAGRAPHS,
    structuralSha256: sha(`pack-${packId}-chapter-${number}`),
  }));
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

const pack = (packId: number, episodeNumber: string | null): ContinuityPackInput => ({
  packId,
  episodeNumber,
  draftId: 900 + packId,
  version: 1,
  draftSha256: sha(`pack-${packId}`),
});

const analyze = (
  chapters: ContinuityChapterInput[],
  packs: ContinuityPackInput[] = [pack(1, "001-030")],
  includeInPackDuplicateContent = true
) => analyzeChapterContinuity({ chapters, packs, includeInPackDuplicateContent });

const kinds = (findings: ContinuityFinding[]) => findings.map(finding => finding.kind);
const sortedKinds = (findings: ContinuityFinding[]) => [...kinds(findings)].sort();
const byKind = (findings: ContinuityFinding[]) => Object.fromEntries(findings.map(finding => [finding.kind, finding]));

describe("continuityPackRange + orderContinuityPacks", () => {
  it("reads a pack's coverage from its episode range or its single number", () => {
    expect(continuityPackRange("001-030")).toEqual({ start: 1, end: 30, count: 30 });
    expect(continuityPackRange("5")).toEqual({ start: 5, end: 5, count: 1 });
    expect(continuityPackRange("031-060")).toEqual({ start: 31, end: 60, count: 30 });
  });

  it("refuses what is neither a single number nor a range (the repo's own range primitive decides)", () => {
    for (const value of [null, "", "ตอนที่ 1", "1..30", "1-"]) {
      expect(continuityPackRange(value), String(value)).toBeNull();
    }
  });

  it("orders packs by the start of their range, unparseable ones last", () => {
    const ordered = orderContinuityPacks([pack(3, "061-090"), pack(9, null), pack(1, "001-030"), pack(2, "031-060")]);
    expect(ordered.map(entry => entry.packId)).toEqual([1, 2, 3, 9]);
  });
});

describe("analyzeChapterContinuity - a sound sequence", () => {
  it("reports nothing for a complete, ordered pack", () => {
    expect(analyze(sequence([1, 2, 3, 4, 5]), [pack(1, "001-005")])).toEqual([]);
  });

  it("reports nothing for short chapters when the whole novel is short (no noise)", () => {
    const short = sequence([1, 2, 3, 4], { paragraphCount: () => 5 });
    expect(kinds(analyze(short, [pack(1, "001-004")]))).toEqual([]);
  });
});

describe("analyzeChapterContinuity - broken numbering", () => {
  it("duplicate chapter number: one finding naming every tab that carries it", () => {
    const chapters = sequence([1, 2, 2, 3]);
    // Different text: a duplicated NUMBER is not necessarily duplicated TEXT.
    chapters[2] = { ...chapters[2]!, structuralSha256: sha("another chapter 2") };
    const findings = analyze(chapters, [pack(1, "001-003")]);
    expect(kinds(findings)).toEqual(["duplicate_chapter_number"]);
    expect(findings[0]).toMatchObject({
      severity: "error",
      chapterNumbers: ["2"],
      chapterIds: [2101, 2102],
      sourceTabIds: ["p1-tab-2", "p1-tab-3"],
      packIds: [1],
      details: { tabs: [{ packId: 1, tabOrder: 2 }, { packId: 1, tabOrder: 3 }] },
    });
  });

  it("missing chapter inside the pack's range is reported once per number (not twice by two rules)", () => {
    const findings = analyze(sequence([1, 2, 4, 5]), [pack(1, "001-005")]);
    expect(kinds(findings)).toEqual(["missing_chapter"]);
    expect(findings[0]).toMatchObject({ severity: "error", chapterNumbers: ["3"], chapterIds: [], packIds: [1] });
  });

  it("chapters a pack never received are missing too", () => {
    const findings = analyze(sequence([1, 2, 3]), [pack(1, "001-005")]);
    expect(findings.map(finding => finding.chapterNumbers)).toEqual([["4"], ["5"]]);
  });

  it("missing between two neighbours when the pack has no usable range", () => {
    const findings = analyze(sequence([1, 2, 5]), [pack(1, null)]);
    expect(kinds(findings)).toEqual(["missing_chapter", "missing_chapter"]);
    expect(findings.map(finding => finding.chapterNumbers)).toEqual([["3"], ["4"]]);
    expect(findings[0]).toMatchObject({ chapterIds: [2101, 2102], details: { between: { from: 2, to: 5 } } });
  });

  it("out-of-order chapter (บทสลับ): a chapter numbered lower than the one before it in reading order", () => {
    const findings = analyze(sequence([1, 3, 2, 4]), [pack(1, "001-004")]);
    expect(kinds(findings)).toEqual(["out_of_order_chapter"]);
    expect(findings[0]).toMatchObject({
      severity: "error",
      chapterNumbers: ["3", "2"],
      chapterIds: [2101, 2102],
      sourceTabIds: ["p1-tab-2", "p1-tab-3"],
      details: { from: 3, to: 2 },
    });
  });

  it("a pack whose chapters run 2, 1 is out of order, and nothing is missing", () => {
    expect(kinds(analyze(sequence([2, 1]), [pack(1, "001-002")]))).toEqual(["out_of_order_chapter"]);
  });

  it("a chapter that cannot be placed is reported as unnumbered or range-shaped - never guessed", () => {
    const chapters = sequence([1, 2, null]);
    // The second tab carries a range-shaped heading instead of a chapter number.
    chapters[1] = { ...chapters[1]!, chapterNumber: "001-030", title: "บทที่ 001-030", chapterTitle: "บทที่ 001-030" };
    const findings = analyze(chapters, [pack(1, "001-002")]);
    expect(sortedKinds(findings)).toEqual(["missing_chapter", "range_shaped_chapter", "unnumbered_chapter"]);
    expect(byKind(findings).unnumbered_chapter).toMatchObject({ severity: "info", chapterIds: [2102], chapterNumbers: [] });
    expect(byKind(findings).range_shaped_chapter).toMatchObject({
      severity: "error",
      chapterIds: [2101],
      chapterNumbers: ["001-030"],
    });
    // Chapter 2 has no usable number, so the pack is missing it.
    expect(byKind(findings).missing_chapter).toMatchObject({ chapterNumbers: ["2"] });
  });
});

describe("analyzeChapterContinuity - pack boundaries of a novel", () => {
  it("two packs whose ranges overlap report the overlap - and nothing else when each chapter exists once", () => {
    const findings = analyze(
      [...sequence(range(1, 30), { packId: 1 }), ...sequence(range(31, 60), { packId: 2 })],
      [pack(1, "001-030"), pack(2, "025-060")]
    );
    expect(kinds(findings)).toEqual(["pack_range_overlap"]);
    expect(findings[0]).toMatchObject({
      severity: "error",
      chapterNumbers: ["25", "30"],
      chapterIds: [],
      packIds: [1, 2],
      details: { overlapStart: 25, overlapEnd: 30, ranges: ["001-030", "025-060"] },
    });
  });

  it("chapters really shipped by two overlapping packs are duplicate chapter numbers", () => {
    const findings = analyze(
      [...sequence(range(1, 30), { packId: 1 }), ...sequence(range(25, 60), { packId: 2 })],
      [pack(1, "001-030"), pack(2, "025-060")]
    );
    expect(sortedKinds(findings)).toEqual([
      ...Array.from({ length: 6 }, () => "duplicate_chapter_number"),
      "out_of_order_chapter",
      "pack_range_overlap",
    ]);
    const duplicates = findings.filter(finding => finding.kind === "duplicate_chapter_number");
    expect(duplicates.map(finding => finding.chapterNumbers)).toEqual([["25"], ["26"], ["27"], ["28"], ["29"], ["30"]]);
    for (const duplicate of duplicates) expect(duplicate.packIds).toEqual([1, 2]);
  });

  it("a gap between two packs is reported as a gap (not as missing chapters)", () => {
    const findings = analyze(
      [...sequence(range(1, 30), { packId: 1 }), ...sequence(range(32, 60), { packId: 2 })],
      [pack(1, "001-030"), pack(2, "032-060")]
    );
    expect(kinds(findings)).toEqual(["pack_range_gap"]);
    expect(findings[0]).toMatchObject({
      severity: "warning",
      chapterNumbers: ["31"],
      chapterIds: [],
      packIds: [1, 2],
      details: { gapStart: 31, gapEnd: 31 },
    });
  });

  it("back-to-back packs are sound, whatever order the packs were loaded in", () => {
    const findings = analyze(
      [...sequence(range(31, 60), { packId: 2 }), ...sequence(range(1, 30), { packId: 1 })],
      [pack(2, "031-060"), pack(1, "001-030")]
    );
    expect(findings).toEqual([]);
  });

  it("a pack whose episode number cannot be read is flagged, not skipped silently", () => {
    const findings = analyze(sequence([1]), [pack(1, "ตอนพิเศษ")]);
    expect(kinds(findings)).toEqual(["pack_range_unparsed"]);
    expect(findings[0]).toMatchObject({ severity: "info", packIds: [1], details: { episodeNumber: "ตอนพิเศษ" } });
  });
});

describe("analyzeChapterContinuity - duplicated and truncated chapters", () => {
  it("the same chapter pasted into two packs is a duplicate even across pack boundaries", () => {
    const text = sha("same text");
    const findings = analyze(
      [
        { ...sequence([5], { packId: 1 })[0]!, structuralSha256: text },
        { ...sequence([6], { packId: 2 })[0]!, structuralSha256: text },
      ],
      [pack(1, "005"), pack(2, "006")],
      false
    );
    expect(kinds(findings)).toEqual(["duplicate_content"]);
    expect(findings[0]).toMatchObject({
      severity: "error",
      chapterIds: [2100, 2200],
      chapterNumbers: ["5", "6"],
      packIds: [1, 2],
      details: { contentSha256: text },
    });
  });

  it("a duplicate inside one pack is reported only when the caller is not already running the text checkers", () => {
    const text = sha("same text");
    const inPack = [
      { ...sequence([5])[0]!, structuralSha256: text },
      { ...sequence([6])[0]!, chapterId: 2101, tabOrder: 2, structuralSha256: text },
    ];
    expect(kinds(analyze(inPack, [pack(1, "005-006")], false))).toEqual([]);
    expect(kinds(analyze(inPack, [pack(1, "005-006")], true))).toEqual(["duplicate_content"]);
  });

  it("empty chapters are errors; a chapter far shorter than the others may be truncated", () => {
    const chapters = sequence([1, 2, 3, 4, 5, 6], {
      paragraphCount: number => (number === 2 ? 10 : number === 6 ? 0 : 100),
    });
    const findings = analyze(chapters, [pack(1, "001-006")]);
    expect(sortedKinds(findings)).toEqual(["empty_tab", "short_chapter"]);
    expect(byKind(findings).empty_tab).toMatchObject({ severity: "error", chapterIds: [2105] });
    expect(byKind(findings).short_chapter).toMatchObject({
      severity: "info",
      chapterIds: [2101],
      details: { paragraphCount: 10, medianParagraphCount: 100 },
    });
  });
});

describe("continuity findings - identity, order and summary", () => {
  it("findingKey is a stable digest of what is wrong and where (usable as an issue dedupeKey)", () => {
    const first = analyze(sequence([1, 3, 2]), [pack(1, "001-003")]);
    const again = analyze([...sequence([1, 3, 2])].reverse(), [pack(1, "001-003")]);
    expect(kinds(first)).toEqual(["out_of_order_chapter"]);
    expect(again.map(finding => finding.findingKey)).toEqual(first.map(finding => finding.findingKey));
    for (const finding of first) expect(finding.findingKey).toMatch(/^[a-f0-9]{64}$/);

    // The same problem on other tabs is another problem.
    const elsewhere = analyze(sequence([4, 6, 5], { packId: 2 }), [pack(2, "004-006")]);
    expect(kinds(elsewhere)).toEqual(["out_of_order_chapter"]);
    expect(elsewhere[0]?.findingKey).not.toBe(first[0]?.findingKey);
  });

  it("the identity follows the STABLE source tab ids, not the draft tab ids re-minted by every edit", () => {
    const before = sequence([1, 3, 2]);
    const afterEdit = before.map(chapter => ({ ...chapter, chapterId: chapter.chapterId + 500 }));
    const keysOf = (chapters: ContinuityChapterInput[]) =>
      analyze(chapters, [pack(1, "001-003")]).map(finding => finding.findingKey);
    expect(keysOf(afterEdit)).toEqual(keysOf(before));
    // ...but moving the problem to other tabs is another problem.
    const otherTabs = before.map(chapter => ({ ...chapter, sourceTabId: `other-${chapter.sourceTabId}` }));
    expect(keysOf(otherTabs)).not.toEqual(keysOf(before));
    // Two pack-level findings of the same kind never collapse into one.
    const overlaps = analyze(
      [...sequence(range(1, 30), { packId: 1 }), ...sequence(range(31, 60), { packId: 2 }), ...sequence(range(61, 80), { packId: 3 })],
      [pack(1, "001-030"), pack(2, "025-060"), pack(3, "058-080")]
    );
    const gapFindings = overlaps.filter(finding => finding.kind === "pack_range_overlap");
    expect(gapFindings).toHaveLength(2);
    expect(new Set(gapFindings.map(finding => finding.findingKey)).size).toBe(2);
  });

  it("findings come in reading order, errors before warnings before info", () => {
    const chapters = sequence([1, 2, 4, 3], { paragraphCount: number => (number === 2 ? 0 : 40) });
    const findings = analyze(chapters, [pack(1, "001-006")]);
    expect(kinds(findings)).toEqual(["empty_tab", "out_of_order_chapter", "missing_chapter", "missing_chapter"]);
    expect(findings.map(finding => finding.chapterNumbers)).toEqual([[], ["4", "3"], ["5"], ["6"]]);
  });

  it("summarize counts by kind and severity", () => {
    const findings = analyze(sequence([1, 2, 4], { paragraphCount: number => (number === 2 ? 0 : 40) }), [pack(1, "001-004")]);
    expect(kinds(findings)).toEqual(["empty_tab", "missing_chapter"]);
    const summary = summarizeContinuityFindings(findings);
    expect(summary).toMatchObject({ findingCount: 2, errorCount: 2, warningCount: 0, infoCount: 0 });
    expect(summary.counts.empty_tab).toBe(1);
    expect(summary.counts.missing_chapter).toBe(1);
    expect(summary.counts.out_of_order_chapter).toBe(0);
    expect(Object.values(summary.counts).reduce((total, count) => total + count, 0)).toBe(findings.length);
  });
});

describe("continuityFindingsFromEngine + mergeContinuityFindings", () => {
  const chapters = sequence([1, 2, 3]);

  const anomaly = (overrides: Partial<EditorialStructuralAnomaly>): EditorialStructuralAnomaly => ({
    anomalyKey: "anomaly-key",
    anomalyType: "empty_tab",
    severity: "error",
    sourceTabId: "p1-tab-1",
    tabTitle: "บทที่ 1",
    chapterNumber: "1",
    relatedSourceTabIds: [],
    message: "แท็บว่าง",
    details: { reason: "test" },
    ...overrides,
  });

  const heading = (overrides: Partial<EditorialFullCheckerFinding>): EditorialFullCheckerFinding => ({
    findingId: sha("finding"),
    code: "malformed_chapter_heading",
    category: "heading",
    severity: "error",
    sourceTabId: "p1-tab-2",
    paragraphKey: null,
    offsetEncoding: null,
    startOffset: null,
    endOffset: null,
    evidence: "บทที่ ๑๒",
    repairPolicy: "none",
    autoFixable: false,
    sourceIdentity: "p1-tab-2",
    ...overrides,
  });

  it("converts what the text checkers found into the same finding shape, keeping their evidence keys", () => {
    const [finding] = continuityFindingsFromEngine({
      structuralAnomalies: [anomaly({})],
      headingFindings: [],
      chapters,
      confirmedSourceNoteKeys: new Set(),
    });
    expect(finding).toMatchObject({
      kind: "empty_tab",
      severity: "error",
      chapterIds: [2100],
      sourceTabIds: ["p1-tab-1"],
      packIds: [1],
      evidenceKey: "anomaly-key",
      details: { reason: "test", tabTitle: "บทที่ 1" },
      confirmedSourceNote: false,
    });
  });

  it("maps every structural anomaly kind and marks an editor-confirmed source note", () => {
    const mapped: Array<[EditorialStructuralAnomaly["anomalyType"], string]> = [
      ["missing_expected_chapter", "missing_chapter"],
      ["duplicate_chapter_number", "duplicate_chapter_number"],
      ["duplicate_content_exact", "duplicate_content"],
      ["duplicate_content_near", "near_duplicate_content"],
      ["tab_count_mismatch", "tab_count_mismatch"],
      ["source_note_only", "source_note_only"],
    ];
    for (const [anomalyType, kind] of mapped) {
      const [finding] = continuityFindingsFromEngine({
        structuralAnomalies: [anomaly({ anomalyType, sourceTabId: null, chapterNumber: "4" })],
        headingFindings: [],
        chapters,
        confirmedSourceNoteKeys: new Set(["anomaly-key"]),
      });
      expect(finding?.kind, anomalyType).toBe(kind);
      expect(finding?.evidenceKey, anomalyType).toBe("anomaly-key");
      // A missing chapter has no tab of its own: it is identified by its number.
      if (anomalyType === "missing_expected_chapter") {
        expect(finding?.chapterNumbers).toEqual(["4"]);
        expect(finding?.chapterIds).toEqual([]);
      }
      expect(finding?.confirmedSourceNote).toBe(anomalyType === "source_note_only");
    }
  });

  it("keeps only the malformed-heading finding of the full checker (numbering and order come from the metadata)", () => {
    const findings = continuityFindingsFromEngine({
      structuralAnomalies: [],
      headingFindings: [
        heading({}),
        heading({ code: "out_of_order_chapter", findingId: sha("f2"), sourceTabId: "p1-tab-3" }),
        heading({ code: "unexpected_chapter_jump", findingId: sha("f3") }),
      ],
      chapters,
      confirmedSourceNoteKeys: new Set(),
    });
    expect(kinds(findings)).toEqual(["malformed_chapter_heading"]);
    expect(findings[0]).toMatchObject({
      chapterIds: [2101],
      evidenceKey: sha("finding"),
      details: { paragraphKey: null, heading: "บทที่ ๑๒" },
      message: 'Chapter tab "บทที่ 2" has a heading that could not be parsed into a chapter number: บทที่ ๑๒',
    });
  });

  it("merges: the engine's finding wins over the metadata twin, everything else is kept once", () => {
    const twins = sequence([2, 3, 2]);
    const engine = continuityFindingsFromEngine({
      structuralAnomalies: [
        anomaly({
          anomalyType: "duplicate_chapter_number",
          sourceTabId: "p1-tab-1",
          tabTitle: "บทที่ 2",
          chapterNumber: "2",
          relatedSourceTabIds: ["p1-tab-3"],
        }),
      ],
      headingFindings: [],
      chapters: twins,
      confirmedSourceNoteKeys: new Set(),
    });
    const metadata = analyze(twins, [pack(1, "002-003")], false);
    expect(kinds(metadata)).toEqual(["duplicate_chapter_number", "out_of_order_chapter"]);

    const merged = mergeContinuityFindings(engine, metadata);
    expect(kinds(merged)).toEqual(["duplicate_chapter_number", "out_of_order_chapter"]);
    // The survivor is the engine's (it carries the evidence key the Editorial Workspace shows).
    expect(merged[0]?.evidenceKey).toBe("anomaly-key");
    expect(mergeContinuityFindings(metadata, metadata).map(finding => finding.findingKey)).toEqual(
      metadata.map(finding => finding.findingKey)
    );
  });

  it("the scan version is part of every finding identity", () => {
    expect(EDITORIAL_CONTINUITY_SCAN_VERSION).toBe("workspace-editorial-continuity-scan-v1");
  });
});
