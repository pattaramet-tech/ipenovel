import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { EditorialFullCheckerFinding } from "./editorialFullChecker.domain";
import type { EditorialStructuralAnomaly } from "./editorialStructuralAnomaly.domain";
import {
  CONTINUITY_ENGINE_MAX_PAIR_CHARS,
  CONTINUITY_FINDINGS_MAX,
  EDITORIAL_CONTINUITY_SCAN_VERSION,
  analyzeChapterContinuity,
  buildContinuityCoverage,
  continuityFindingsFromEngine,
  continuityComparedLength,
  continuityPackRange,
  continuityEnginePairChars,
  continuityWindows,
  limitContinuityFindings,
  mergeContinuityFindings,
  orderContinuityPacks,
  summarizeContinuityFindings,
  type ContinuityChapterInput,
  type ContinuityCoverage,
  type ContinuityFinding,
  type ContinuityPackInput,
  type ContinuityWindowPlan,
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

// IPE-PLUGIN-001E-R1: the distance between two chapter numbers comes from
// user-controlled metadata (a pack's episode range, a chapter heading) and
// has no upper bound, so the analysis records gaps as ranges and must never
// walk them - one mistyped number must not be able to stall the server.
describe("analyzeChapterContinuity - bounded by user-controlled numbers", () => {
  it("a gap between two far-apart pack ranges is one finding, never a number-by-number walk", () => {
    const findings = analyze([], [pack(1, "0001-0030"), pack(2, "9999999701-9999999730")]);
    const gaps = findings.filter(finding => finding.kind === "pack_range_gap");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ severity: "warning", chapterNumbers: ["31", "9999999700"] });
    // Only the two 30-wide pack ranges are listed number by number.
    expect(findings).toHaveLength(1 + 30 + 30);
  });

  it("a chapter numbered billions away from its neighbour is ONE range finding, not a loop", () => {
    const findings = analyze(sequence([1, 999999999]), [pack(1, null)]);
    const missing = findings.filter(finding => finding.kind === "missing_chapter");
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({
      severity: "error",
      chapterNumbers: ["2", "999999998"],
      chapterIds: [2100, 2101],
      details: { between: { from: 1, to: 999999999 }, missingCount: 999999997 },
    });
    expect(missing[0]!.message).toContain("999999997 numbers in a row");
  });

  it("runs up to the run limit stay one finding per number; beyond it they collapse into one", () => {
    const exactly = analyze(sequence([1, 52]), [pack(1, null)]);
    expect(exactly.filter(finding => finding.kind === "missing_chapter")).toHaveLength(50);
    expect(exactly.find(finding => finding.kind === "missing_chapter")).toMatchObject({
      chapterNumbers: ["2"],
      details: { between: { from: 1, to: 52 } },
    });

    const over = analyze(sequence([1, 53]), [pack(1, null)]);
    const missing = over.filter(finding => finding.kind === "missing_chapter");
    expect(missing.map(finding => finding.chapterNumbers)).toEqual([["2", "52"]]);
    expect(missing[0]).toMatchObject({ chapterIds: [2100, 2101] });
  });

  it("a collapsed span leaves out the chapters that exist elsewhere in the novel", () => {
    const chapters = [
      ...sequence([1], { packId: 1 }),
      ...sequence([1000], { packId: 2 }),
      ...sequence([500], { packId: 3 }),
    ];
    const findings = analyze(chapters, [pack(1, null), pack(2, null), pack(3, null)]);
    // 2-499 and 501-999: chapter 500 itself is never reported missing.
    expect(
      findings.filter(finding => finding.kind === "missing_chapter").map(finding => finding.chapterNumbers)
    ).toEqual([
      ["2", "499"],
      ["501", "999"],
    ]);
  });

  it("numbers already reported by a pack rule are not reported again by the walk", () => {
    const chapters = [...sequence([1], { packId: 1 }), ...sequence([2000], { packId: 2 })];
    const findings = analyze(chapters, [pack(1, "0001-1000"), pack(2, "2000-2000")]);
    expect(
      findings.filter(finding => finding.kind === "missing_chapter").map(finding => [finding.chapterNumbers, finding.packIds])
    ).toEqual([[["2", "1000"], [1]]]);
    expect(findings.filter(finding => finding.kind === "pack_range_gap").map(finding => finding.chapterNumbers)).toEqual([
      ["1001", "1999"],
    ]);
  });

  it("one duplicate-number finding cannot fill the answer: its per-tab breakdown is capped", () => {
    const findings = analyze(sequence(range(1, 150).map(() => 7)), [pack(1, null)]);
    const duplicate = findings.find(finding => finding.kind === "duplicate_chapter_number")!;
    expect(duplicate.chapterIds).toHaveLength(150);
    expect(duplicate.details.tabs).toHaveLength(CONTINUITY_FINDINGS_MAX);
    expect(duplicate.details.tabsTruncated).toBe(true);
  });
});

describe("limitContinuityFindings", () => {
  const finding = (index: number, severity: ContinuityFinding["severity"]): ContinuityFinding => ({
    findingKey: String(index),
    kind: "missing_chapter",
    severity,
    message: "",
    chapterNumbers: [],
    chapterIds: [],
    sourceTabIds: [],
    packIds: [],
    details: {},
    evidenceKey: null,
    confirmedSourceNote: false,
  });

  it("keeps at most the limit, every error before any info, still in the order the scan produced", () => {
    const infos = Array.from({ length: 60 }, (_, index) => finding(index, "info"));
    const errors = Array.from({ length: 60 }, (_, index) => finding(60 + index, "error"));
    const limited = limitContinuityFindings([...infos, ...errors]);
    expect(limited.truncated).toBe(true);
    expect(limited.findings).toHaveLength(CONTINUITY_FINDINGS_MAX);
    // The list keeps its reading order: the first infos in place, then every error.
    expect(limited.findings.map(entry => entry.findingKey)).toEqual([
      ...infos.slice(0, CONTINUITY_FINDINGS_MAX - errors.length).map(entry => entry.findingKey),
      ...errors.map(entry => entry.findingKey),
    ]);
  });

  it("returns the list untouched while it fits", () => {
    const findings = [finding(1, "warning"), finding(2, "error")];
    expect(limitContinuityFindings(findings)).toEqual({ findings, truncated: false, nextOffset: null, tag: null });
  });

  // A window answer repeats the pack's errors and adds the window's
  // near-identical chapters: the cap must not hide what only that answer has.
  it("keeps the lead findings before any other, still in the order the scan produced", () => {
    const errors = Array.from({ length: 150 }, (_, index) => finding(index, "error"));
    const near = Array.from({ length: 5 }, (_, index) => finding(150 + index, "warning"));
    const limited = limitContinuityFindings([...errors, ...near], new Set(near));
    expect(limited.truncated).toBe(true);
    expect(limited.findings).toHaveLength(CONTINUITY_FINDINGS_MAX);
    expect(limited.findings.map(entry => entry.findingKey)).toEqual([
      ...errors.slice(0, CONTINUITY_FINDINGS_MAX - near.length).map(entry => entry.findingKey),
      ...near.map(entry => entry.findingKey),
    ]);
    // Without the lead the warnings are exactly what the errors push out.
    expect(limitContinuityFindings([...errors, ...near]).findings.some(entry => entry.severity === "warning")).toBe(false);
  });

  // A list longer than one page must stay reachable: no finding may exist
  // that no page ever lists.
  it("pages a long list in one fixed order, so that every finding comes exactly once", () => {
    const infos = Array.from({ length: 60 }, (_, index) => finding(index, "info"));
    const errors = Array.from({ length: 150 }, (_, index) => finding(60 + index, "error"));
    const warnings = Array.from({ length: 30 }, (_, index) => finding(210 + index, "warning"));
    const all = [...infos, ...errors, ...warnings];
    const walk = (lead?: ReadonlySet<ContinuityFinding>) => {
      const pages: Array<ReturnType<typeof limitContinuityFindings>> = [];
      let offset = 0;
      for (let guard = 0; guard < 10; guard += 1) {
        const page = limitContinuityFindings(all, lead, offset);
        pages.push(page);
        if (page.nextOffset === null) return pages;
        expect(page.nextOffset).toBe(offset + page.findings.length);
        offset = page.nextOffset;
      }
      throw new Error("the pages never ended");
    };

    const pages = walk();
    // 240 findings: pages of 100, 100 and 40 - the flag true exactly while a page follows.
    expect(pages.map(page => page.findings.length)).toEqual([100, 100, 40]);
    expect(pages.map(page => page.truncated)).toEqual([true, true, false]);
    const seen = pages.flatMap(page => page.findings.map(entry => entry.findingKey));
    expect(seen).toHaveLength(240);
    expect(new Set(seen).size).toBe(240);
    // Each page is the next slice of one fixed order - errors, warnings, infos ...
    const order = [...errors, ...warnings, ...infos].map(entry => entry.findingKey);
    expect(pages.map(page => page.findings.map(entry => entry.findingKey).sort())).toEqual(
      [0, 100, 200].map(start => order.slice(start, start + CONTINUITY_FINDINGS_MAX).sort())
    );
    // ... and keeps the order the scan produced.
    for (const page of pages) {
      const positions = page.findings.map(entry => all.indexOf(entry));
      expect(positions.slice().sort((left, right) => left - right), positions.join(",")).toEqual(positions);
    }
    // A page asked for on its own is the one the walk gave.
    expect(limitContinuityFindings(all, new Set(), 100)).toEqual(pages[1]);
    // The last page is the end of it.
    expect(pages[2]!.nextOffset).toBeNull();

    // With a lead set the led findings are on the first page and the pages still cover everything.
    const lead = new Set(warnings.slice(0, 5));
    const led = walk(lead);
    const firstPageKeys = new Set(led[0]!.findings.map(entry => entry.findingKey));
    for (const entry of Array.from(lead)) expect(firstPageKeys.has(entry.findingKey), entry.findingKey).toBe(true);
    expect(led.flatMap(page => page.findings).length).toBe(240);
  });

  // The scan runs again for every page (nothing is stored): a page asked for
  // from position 100 must be a slice of the list position 100 was counted
  // in. The tag is what the service checks that by.
  it("names the whole ordered list with one tag on every page - and another list, or another order, has another tag", () => {
    const errors = Array.from({ length: 150 }, (_, index) => finding(index, "error"));
    const first = limitContinuityFindings(errors);
    expect(first.tag).toMatch(/^[0-9a-f]{16}$/);
    // Every page of the list carries it, wherever the page starts...
    expect(limitContinuityFindings(errors, new Set(), 100).tag).toBe(first.tag);
    expect(limitContinuityFindings(errors, new Set(), 50).tag).toBe(first.tag);
    // ...also the last one, which has no page after it.
    expect(limitContinuityFindings(errors, new Set(), 100)).toMatchObject({ nextOffset: null, truncated: false, tag: first.tag });
    // It is the ordered list's, not the page's: other findings, another order.
    expect(limitContinuityFindings([...errors.slice(1), errors[0]!]).tag).not.toBe(first.tag);
    expect(limitContinuityFindings([...errors, finding(150, "error")]).tag).not.toBe(first.tag);
    expect(limitContinuityFindings(errors.slice(0, -1)).tag).not.toBe(first.tag);
    const demoted = errors.map((entry, index) => (index === 7 ? { ...entry, severity: "info" as const } : entry));
    expect(limitContinuityFindings(demoted).tag).not.toBe(first.tag);
    // A lead changes the order only when it moves a finding.
    expect(limitContinuityFindings(errors, new Set([errors[140]!])).tag).not.toBe(first.tag);
    expect(limitContinuityFindings(errors, new Set([errors[0]!])).tag).toBe(first.tag);
    // A list that fits one page has none: there is no further page to cut for.
    expect(limitContinuityFindings(errors.slice(0, 100)).tag).toBeNull();
  });
});

// IPE-PLUGIN-001E-R1: the text engines are quadratic in the tab count and run
// synchronously - measured 1.7 s for 50 chapters and 28.7 s for 300.
describe("continuityEnginePairChars", () => {
  const chapter = (length: number) => ({ paragraphs: [{ text: "x".repeat(length) }] });

  it("is what comparing every pair once reads: each tab with every other tab, over the tabs the engines would pair up", () => {
    const fifty = Array.from({ length: 50 }, () => chapter(10_000));
    expect(continuityEnginePairChars(fifty)).toBe(49 * 50 * 10_000);
    // A tab under 500 characters is never paired, so it costs nothing.
    expect(continuityEnginePairChars([chapter(499), ...fifty])).toBe(49 * 50 * 10_000);
    expect(continuityEnginePairChars([chapter(499)])).toBe(0);
    expect(continuityEnginePairChars([chapter(600)])).toBe(0);
  });

  it("keeps a 50-chapter pack of ordinary chapters inside the budget, and a pack one chapter bigger outside", () => {
    expect(continuityEnginePairChars(Array.from({ length: 50 }, () => chapter(9_500)))).toBeLessThanOrEqual(CONTINUITY_ENGINE_MAX_PAIR_CHARS);
    expect(continuityEnginePairChars(Array.from({ length: 51 }, () => chapter(10_000)))).toBeGreaterThan(CONTINUITY_ENGINE_MAX_PAIR_CHARS);
    expect(continuityEnginePairChars(Array.from({ length: 300 }, () => chapter(3_700)))).toBeGreaterThan(CONTINUITY_ENGINE_MAX_PAIR_CHARS);
  });
});

// IPE-PLUGIN-001E-R1: a pack above the budget is compared one window per
// call, and the windows together must compare every pair exactly once.
describe("continuityWindows", () => {
  const BUDGET = CONTINUITY_ENGINE_MAX_PAIR_CHARS;
  type Tab = { tabOrder: number; paragraphs: ReadonlyArray<{ text: string }> };
  const tabsOf = (lengths: ReadonlyArray<number>): Tab[] =>
    lengths.map((length, index) => ({ tabOrder: index, paragraphs: [{ text: "x".repeat(length) }] }));
  const uniform = (count: number, chars = 10_000) => tabsOf(Array.from({ length: count }, () => chars));
  /** "row<column" for every pair of tab indexes a window compares. */
  const pairsOf = (plan: ContinuityWindowPlan) => {
    const columns = Array.from({ length: plan.last - plan.first + 1 }, (_, offset) => plan.first + offset);
    return plan.rows.flatMap(row => columns.filter(column => column > row).map(column => `${row}<${column}`));
  };
  const costOf = (tabs: Tab[], plan: ContinuityWindowPlan) =>
    pairsOf(plan).reduce((sum, pair) => {
      const [row, column] = pair.split("<").map(Number);
      return sum + continuityComparedLength(tabs[row]!) + continuityComparedLength(tabs[column]!);
    }, 0);
  const expectEveryPairOnce = (tabs: Tab[], plans: ContinuityWindowPlan[], budget = BUDGET) => {
    const pairs = plans.flatMap(pairsOf);
    // No pair twice...
    expect(new Set(pairs).size).toBe(pairs.length);
    // ...and every pair once.
    const every = tabs.flatMap((_, row) => tabs.flatMap((__, column) => (column > row ? [`${row}<${column}`] : [])));
    expect(pairs.slice().sort()).toEqual(every.sort());
    for (const plan of plans) {
      expect(costOf(tabs, plan), `window ${plan.index}`).toBeLessThanOrEqual(budget);
    }
    expect(plans.map(plan => plan.index)).toEqual(plans.map((_, index) => index));
    expect(plans.every(plan => plan.count === plans.length)).toBe(true);
  };

  it("gives a pack that fits one call a single window that is every pair, and nothing to a pack without two tabs", () => {
    expect(continuityWindows(uniform(50), { budgetPairChars: BUDGET })).toEqual([
      { index: 0, count: 1, rows: Array.from({ length: 49 }, (_, index) => index), first: 1, last: 49 },
    ]);
    expect(continuityWindows([], { budgetPairChars: BUDGET })).toEqual([]);
    expect(continuityWindows(uniform(1), { budgetPairChars: BUDGET })).toEqual([]);
  });

  it("splits a pack that is too big into windows that together compare every pair once, each inside the budget", () => {
    const eighty = uniform(80);
    const plans = continuityWindows(eighty, { budgetPairChars: BUDGET });
    expectEveryPairOnce(eighty, plans);
    // The front chapters have the most chapters behind them, so the first
    // windows hold the fewest: rows, first and last chapter compared with.
    expect(plans.map(plan => [plan.rows.length, plan.first, plan.last])).toEqual([
      [17, 1, 79],
      [25, 18, 79],
      [37, 43, 79],
    ]);

    const threeHundred = uniform(300, 3_700);
    const wide = continuityWindows(threeHundred, { budgetPairChars: BUDGET });
    expectEveryPairOnce(threeHundred, wide);
    expect(wide.length).toBeGreaterThan(1);

    // Chapters of different lengths, in no particular order.
    const varied = tabsOf(Array.from({ length: 120 }, (_, index) => 600 + ((index * 7919) % 37) * 310));
    const mixed = continuityWindows(varied, { budgetPairChars: BUDGET });
    expectEveryPairOnce(varied, mixed);
    expect(mixed.length).toBeGreaterThan(1);
  });

  it("gives a very long chapter several windows of its own without losing or repeating a pair", () => {
    const tabs = tabsOf([360_000, ...Array.from({ length: 100 }, () => 8_500)]);
    const plans = continuityWindows(tabs, { budgetPairChars: BUDGET });
    expectEveryPairOnce(tabs, plans);
    // 67 chapters fit behind the long chapter in one window, the other 33 in the next.
    expect(plans.slice(0, 2).map(plan => [plan.rows, plan.first, plan.last])).toEqual([
      [[0], 1, 67],
      [[0], 68, 100],
    ]);
    // The chapters behind it then fill whole rows again.
    expect(plans).toHaveLength(6);
    expect(plans.slice(2).every(plan => plan.first === plan.rows[0]! + 1 && plan.last === 100)).toBe(true);
  });

  it("still compares a pair that is over the budget all by itself - alone", () => {
    const plans = continuityWindows(uniform(3), { budgetPairChars: 1_000 });
    expect(plans.map(plan => [plan.rows, plan.first, plan.last])).toEqual([
      [[0], 1, 1],
      [[0], 2, 2],
      [[1], 2, 2],
    ]);
  });
});

// IPE-PLUGIN-001E-R1: the answer must say which part of the pack it compared.
describe("buildContinuityCoverage", () => {
  const statuses = (coverage: ContinuityCoverage) =>
    Object.fromEntries(coverage.checks.map(check => [check.name, check.status]));
  const duplicateCheck = (coverage: ContinuityCoverage) =>
    coverage.checks.find(check => check.name === "duplicate_content")!;

  it("a novel scan is complete for what it is, and says its text checks are not in scope", () => {
    const coverage = buildContinuityCoverage({
      kind: "novel", tabCount: 12, packCount: 3, duplicateContent: { kind: "pack" }, nextWindow: null,
    });
    expect(coverage.status).toBe("complete");
    expect(coverage.scope).toEqual({ kind: "novel", packCount: 3 });
    expect(statuses(coverage)).toEqual({
      metadata_sequence: "ran",
      chapter_tab_shape: "not_in_scope",
      pack_structure: "not_in_scope",
      heading_sequence: "not_in_scope",
      duplicate_content: "not_in_scope",
    });
    expect(coverage.checks.every(check => (check.status === "ran") === (check.reason === null))).toBe(true);
    expect(duplicateCheck(coverage).reason).toContain("Scan a packId");
    expect(coverage.nextWindow).toBeNull();
  });

  it("a pack compared in one call is complete", () => {
    const coverage = buildContinuityCoverage({
      kind: "pack", tabCount: 30, packCount: 1, duplicateContent: { kind: "pack" }, nextWindow: null,
    });
    expect(coverage.status).toBe("complete");
    expect(coverage.scope).toEqual({ kind: "pack", tabCount: 30 });
    expect(Object.values(statuses(coverage))).toEqual(["ran", "ran", "ran", "ran", "ran"]);
    expect(coverage.checks.every(check => check.reason === null)).toBe(true);
  });

  it("a window answer is partial, says which window of how many it is and what it reached, and which comes next", () => {
    const base = { kind: "pack", tabCount: 80, packCount: 1 } as const;
    const next = { index: 2, draftId: 4_321, offset: 0 };
    const middle = buildContinuityCoverage({
      ...base,
      nextWindow: next,
      duplicateContent: {
        kind: "window",
        index: 1,
        count: 3,
        chapters: { fromTabOrder: 17, toTabOrder: 41 },
        comparedWith: { fromTabOrder: 18, toTabOrder: 79 },
        tabCount: 63,
      },
    });
    expect(middle.status).toBe("partial");
    expect(middle.scope).toEqual({
      kind: "window",
      index: 1,
      count: 3,
      chapters: { fromTabOrder: 17, toTabOrder: 41 },
      comparedWith: { fromTabOrder: 18, toTabOrder: 79 },
      tabCount: 63,
      packTabCount: 80,
    });
    expect(statuses(middle)).toEqual({
      chapter_tab_shape: "ran", pack_structure: "ran", heading_sequence: "ran", duplicate_content: "partial", metadata_sequence: "ran",
    });
    // Every other check ran over the whole pack; only the near-identical
    // comparison is split, and the reason says how to finish it.
    expect(duplicateCheck(middle).reason).toBe(
      "Near-identical text was compared for chapters tabOrder 17..41 against the chapters after them, up to tabOrder 79 - window 2 of 3. " +
        "Continue with the next window: the windows together compare every pair of chapter tabs once. " +
        "Every other check ran over the whole pack in the answer that started this scan; this answer carries only what its window adds."
    );
    expect(middle.nextWindow).toEqual(next);

    // The answer that starts the scan is the one holding the whole pack's findings.
    const opening = buildContinuityCoverage({
      ...base,
      nextWindow: { index: 1, draftId: 4_321, offset: 0 },
      duplicateContent: { kind: "window", index: 0, count: 3, chapters: { fromTabOrder: 0, toTabOrder: 16 }, comparedWith: { fromTabOrder: 1, toTabOrder: 79 }, tabCount: 80 },
    });
    expect(duplicateCheck(opening).reason).toContain("Every other check ran over the whole pack in this answer.");
  });

  it("the last window is still one window of the pack, and says that the chain is now complete", () => {
    const last = buildContinuityCoverage({
      kind: "pack", tabCount: 80, packCount: 1, nextWindow: null,
      duplicateContent: {
        kind: "window", index: 2, count: 3,
        chapters: { fromTabOrder: 79, toTabOrder: 79 }, comparedWith: { fromTabOrder: 79, toTabOrder: 79 }, tabCount: 1,
      },
    });
    expect(last.status).toBe("partial");
    expect(duplicateCheck(last).reason).toBe(
      "Near-identical text was compared for chapters tabOrder 79 against the chapters after them, up to tabOrder 79 - window 3 of 3. " +
        "This is the last window: with the windows before it, every pair of chapter tabs has been compared. " +
        "Every other check ran over the whole pack in the answer that started this scan; this answer carries only what its window adds."
    );
    expect(last.nextWindow).toBeNull();
  });
});
