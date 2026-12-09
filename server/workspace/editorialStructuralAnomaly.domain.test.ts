import { describe, expect, it } from "vitest";

import {
  editorialDuplicateSimilarity,
  evaluateEditorialStructuralAnomalies,
  isExactAcceptedSourceNote,
  parseEditorialEpisodeRange,
  type EditorialStructuralAnomaly,
  type EditorialStructuralTabInput,
} from "./editorialStructuralAnomaly.domain";

function tab(input: {
  sourceTabId: string;
  tabOrder: number;
  chapterNumber?: string | null;
  chapterTitle?: string | null;
  tabTitle?: string;
  paragraphs: string[];
}): EditorialStructuralTabInput {
  return {
    sourceTabId: input.sourceTabId,
    tabOrder: input.tabOrder,
    tabTitle:
      input.tabTitle ??
      (input.chapterNumber
        ? `บทที่ ${input.chapterNumber}${input.chapterTitle ? ` ${input.chapterTitle}` : ""}`
        : `แท็บ ${input.tabOrder + 1}`),
    chapterNumber: input.chapterNumber ?? null,
    chapterTitle: input.chapterTitle ?? null,
    paragraphs: input.paragraphs.map((text, index) => ({
      paragraphKey: `${input.sourceTabId}:p:${index + 1}`,
      paragraphOrder: index + 1,
      sourceParagraphIndex: index + 1,
      text,
    })),
  };
}

describe("Editorial Structural Anomaly domain", () => {
  it("parses episode ranges with zero padding", () => {
    expect(parseEditorialEpisodeRange("046-100")).toEqual({
      start: 46,
      end: 100,
      count: 55,
    });
    expect(parseEditorialEpisodeRange("001 — 040")).toEqual({
      start: 1,
      end: 40,
      count: 40,
    });
  });

  it("detects five end-only tabs and the exact missing chapter numbers in a 046-100 pack", () => {
    const missing = new Set([78, 82, 83, 87, 88]);
    const tabs: EditorialStructuralTabInput[] = [];
    for (let chapter = 46; chapter <= 100; chapter += 1) {
      const tabOrder = chapter - 46;
      tabs.push(
        missing.has(chapter)
          ? tab({
              sourceTabId: `tab-${tabOrder + 1}`,
              tabOrder,
              paragraphs: ["จบตอน"],
            })
          : tab({
              sourceTabId: `tab-${tabOrder + 1}`,
              tabOrder,
              chapterNumber: String(chapter),
              paragraphs: [
                `บทที่ ${chapter}`,
                `เนื้อเรื่องบทที่ ${chapter} มีเหตุการณ์ต่อเนื่องและข้อความจริง`,
                "จบตอน",
              ],
            })
      );
    }

    const result = evaluateEditorialStructuralAnomalies({
      tabs,
      episodeNumber: "046-100",
    });

    expect(result.summary.tabCount).toBe(55);
    expect(result.summary.expectedTabCount).toBe(55);
    expect(result.summary.missingChapterNumbers).toEqual([78, 82, 83, 87, 88]);
    expect(result.summary.counts.end_only_tab).toBe(5);
    expect(result.summary.counts.missing_expected_chapter).toBe(5);
    expect(result.summary.counts.tab_count_mismatch).toBe(0);
  });

  // IPE-064R4B review round 25 (P1): pack-level anomalies were emitted with
  // sourceTabId null, so they never matched any tab in the chapter-scoped
  // issue surfaces and an operator could not see which chapter is missing.
  it("anchors missing_expected_chapter to the nearest preceding chapter tab", () => {
    const tabs: EditorialStructuralTabInput[] = [];
    for (let chapter = 141; chapter <= 190; chapter += 1) {
      if (chapter === 189) continue;
      tabs.push(
        tab({
          sourceTabId: `tab-${chapter}`,
          tabOrder: chapter - 141,
          chapterNumber: String(chapter),
          paragraphs: [
            `บทที่ ${chapter}`,
            `เนื้อเรื่องบทที่ ${chapter} มีเหตุการณ์ต่อเนื่องและข้อความจริง`,
            "จบตอน",
          ],
        })
      );
    }

    const result = evaluateEditorialStructuralAnomalies({
      tabs,
      episodeNumber: "141-190",
    });

    const missing = result.anomalies.filter(
      anomaly => anomaly.anomalyType === "missing_expected_chapter"
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]!.chapterNumber).toBe("189");
    expect(missing[0]!.sourceTabId).toBe("tab-188");
  });

  it("anchors missing_expected_chapter of the first chapter to the pack's first tab and anchors tab_count_mismatch", () => {
    const tabs: EditorialStructuralTabInput[] = [];
    for (let chapter = 142; chapter <= 190; chapter += 1) {
      tabs.push(
        tab({
          sourceTabId: `tab-${chapter}`,
          tabOrder: chapter - 142,
          chapterNumber: String(chapter),
          paragraphs: [
            `บทที่ ${chapter}`,
            `เนื้อเรื่องบทที่ ${chapter} มีเหตุการณ์ต่อเนื่องและข้อความจริง`,
            "จบตอน",
          ],
        })
      );
    }

    const result = evaluateEditorialStructuralAnomalies({
      tabs,
      episodeNumber: "141-190",
    });

    const missingFirst = result.anomalies.find(
      anomaly =>
        anomaly.anomalyType === "missing_expected_chapter" &&
        anomaly.chapterNumber === "141"
    );
    expect(missingFirst?.sourceTabId).toBe("tab-142");
    const mismatch = result.anomalies.find(
      anomaly => anomaly.anomalyType === "tab_count_mismatch"
    );
    expect(mismatch?.sourceTabId).toBe("tab-142");
  });

  it("distinguishes an originally empty tab from a source tab that literally contains only จบตอน", () => {
    const generatedEndOnly = tab({
      sourceTabId: "empty",
      tabOrder: 0,
      paragraphs: ["จบตอน"],
    });
    generatedEndOnly.paragraphs[0]!.sourceParagraphIndex = 0;
    const sourceEndOnly = tab({
      sourceTabId: "end-only",
      tabOrder: 1,
      paragraphs: ["จบตอน"],
    });
    const result = evaluateEditorialStructuralAnomalies({
      tabs: [generatedEndOnly, sourceEndOnly],
    });
    expect(result.summary.counts.empty_tab).toBe(1);
    expect(result.summary.counts.end_only_tab).toBe(1);
  });

  it("treats manually authored negative-index paragraphs as real repaired content", () => {
    const repaired = tab({
      sourceTabId: "manual-repair",
      tabOrder: 0,
      paragraphs: ["บทที่ 9", "เนื้อหาที่เติมด้วย Chapter Editor", "จบตอน"],
    });
    repaired.paragraphs[0]!.sourceParagraphIndex = -1;
    repaired.paragraphs[1]!.sourceParagraphIndex = -2;
    repaired.paragraphs[2]!.sourceParagraphIndex = 0;
    const result = evaluateEditorialStructuralAnomalies({ tabs: [repaired] });
    expect(result.summary.counts.empty_tab).toBe(0);
    expect(result.summary.counts.end_only_tab).toBe(0);
    expect(result.summary.counts.heading_only_tab).toBe(0);
  });

  it("detects heading-only and source-note-only tabs", () => {
    const result = evaluateEditorialStructuralAnomalies({
      episodeNumber: "13-14",
      tabs: [
        tab({
          sourceTabId: "note",
          tabOrder: 0,
          chapterNumber: "13",
          chapterTitle: "หมายเหตุต้นฉบับ",
          paragraphs: ["บทที่ 13 หมายเหตุต้นฉบับ", "จบตอน"],
        }),
        tab({
          sourceTabId: "heading",
          tabOrder: 1,
          chapterNumber: "14",
          paragraphs: ["บทที่ 14", "จบตอน"],
        }),
      ],
    });
    expect(result.summary.counts.source_note_only).toBe(1);
    expect(result.summary.counts.heading_only_tab).toBe(1);
    expect(
      result.anomalies.find(row => row.anomalyType === "source_note_only")
        ?.message
    ).toContain("หมายเหตุจากต้นฉบับ");
  });

  it("detects 304/305-style near-identical chapter bodies", () => {
    const shared =
      "เดิมทีเดรคคิดว่าคุโรกาเนะ อิตารุมาเพียงเพื่อพาอัสคารีกับทาทาระ ยูอิมาเท่านั้น แต่หลังตกลงทุกอย่างเรียบร้อย อีกฝ่ายกลับยังไม่รีบจากไป ชิโนมิยะ คุโรกาเนะเห็นว่าเขามีเรื่องจะพูด จึงถามถึงข่าวก่อนหน้านี้ ".repeat(
        8
      );
    const result = evaluateEditorialStructuralAnomalies({
      episodeNumber: "301-350",
      tabs: [
        tab({
          sourceTabId: "304",
          tabOrder: 3,
          chapterNumber: "304",
          paragraphs: ["บทที่ 304", shared + "อาการของชิซึกุหนักไหม", "จบตอน"],
        }),
        tab({
          sourceTabId: "305",
          tabOrder: 4,
          chapterNumber: "305",
          paragraphs: ["บทที่ 305", shared + "อาการของชิซึกุเป็นอย่างไร", "จบตอน"],
        }),
      ],
    });
    expect(
      result.anomalies.some(
        row =>
          row.anomalyType === "duplicate_content_near" &&
          row.details.leftChapterNumber === "304" &&
          row.details.rightChapterNumber === "305"
      )
    ).toBe(true);
  });

  // IPE-PLUGIN-001E-R1: the near-identical comparison is the only quadratic
  // part of this engine; a caller that cannot afford it on a big pack asks
  // for "exact" and must be able to rely on getting everything else.
  it('duplicateContent: "exact" keeps every identical-text and non-duplicate anomaly and drops only the near-identical ones', () => {
    const shared =
      "เดิมทีเดรคคิดว่าคุโรกาเนะ อิตารุมาเพียงเพื่อพาอัสคารีกับทาทาระ ยูอิมาเท่านั้น แต่หลังตกลงทุกอย่างเรียบร้อย อีกฝ่ายกลับยังไม่รีบจากไป ชิโนมิยะ คุโรกาเนะเห็นว่าเขามีเรื่องจะพูด จึงถามถึงข่าวก่อนหน้านี้ ".repeat(
        8
      );
    const tabs: EditorialStructuralTabInput[] = [
      tab({
        sourceTabId: "304",
        tabOrder: 0,
        chapterNumber: "304",
        paragraphs: ["บทที่ 304", shared + "อาการของชิซึกุหนักไหม", "จบตอน"],
      }),
      // Near-identical to 304 (different last sentence).
      tab({
        sourceTabId: "305",
        tabOrder: 1,
        chapterNumber: "305",
        paragraphs: ["บทที่ 305", shared + "อาการของชิซึกุเป็นอย่างไร", "จบตอน"],
      }),
      // Identical body to 304 under another chapter number.
      tab({
        sourceTabId: "306",
        tabOrder: 2,
        chapterNumber: "306",
        paragraphs: ["บทที่ 306", shared + "อาการของชิซึกุหนักไหม", "จบตอน"],
      }),
      // An end-only tab that carries no chapter number.
      tab({ sourceTabId: "307", tabOrder: 3, paragraphs: ["จบตอน"] }),
    ];
    const isNear = (anomaly: { anomalyType: string }) => anomaly.anomalyType === "duplicate_content_near";
    const full = evaluateEditorialStructuralAnomalies({ episodeNumber: "304-307", tabs });
    const exact = evaluateEditorialStructuralAnomalies({ episodeNumber: "304-307", tabs, duplicateContent: "exact" });

    expect(full.anomalies.filter(isNear).length).toBeGreaterThan(0);
    expect(exact.anomalies.filter(isNear)).toEqual([]);
    // Everything else is the same, anomaly for anomaly.
    expect(exact.anomalies).toEqual(full.anomalies.filter(anomaly => !isNear(anomaly)));
    expect(
      exact.anomalies.some(
        anomaly =>
          anomaly.anomalyType === "duplicate_content_exact" &&
          anomaly.details.leftChapterNumber === "304" &&
          anomaly.details.rightChapterNumber === "306"
      )
    ).toBe(true);
    expect(exact.anomalies.some(anomaly => anomaly.anomalyType === "end_only_tab")).toBe(true);
    expect(exact.summary.tabCount).toBe(full.summary.tabCount);
    expect(exact.summary.anomalyCount).toBe(full.summary.anomalyCount - full.anomalies.filter(isNear).length);
  });

  // IPE-PLUGIN-001E-R1: how the continuity scan splits the quadratic part
  // over several calls - a call compares some tabs (the pivots) with the tabs
  // after them, and the pivots of all calls together are every tab.
  it("nearIdenticalPivots compares near-identical text only for pairs that start at a pivot, and identical text for every pair", () => {
    const shared =
      "เดิมทีเดรคคิดว่าคุโรกาเนะ อิตารุมาเพียงเพื่อพาอัสคารีกับทาทาระ ยูอิมาเท่านั้น แต่หลังตกลงทุกอย่างเรียบร้อย อีกฝ่ายกลับยังไม่รีบจากไป ชิโนมิยะ คุโรกาเนะเห็นว่าเขามีเรื่องจะพูด จึงถามถึงข่าวก่อนหน้านี้ ".repeat(
        8
      );
    const tabs: EditorialStructuralTabInput[] = [
      tab({
        sourceTabId: "304",
        tabOrder: 0,
        chapterNumber: "304",
        paragraphs: ["บทที่ 304", shared + "อาการของชิซึกุหนักไหม", "จบตอน"],
      }),
      tab({
        sourceTabId: "305",
        tabOrder: 1,
        chapterNumber: "305",
        paragraphs: ["บทที่ 305", shared + "อาการของชิซึกุเป็นอย่างไร", "จบตอน"],
      }),
      tab({
        sourceTabId: "306",
        tabOrder: 2,
        chapterNumber: "306",
        paragraphs: ["บทที่ 306", shared + "อาการของชิซึกุหนักไหม", "จบตอน"],
      }),
    ];
    const isNear = (anomaly: EditorialStructuralAnomaly) => anomaly.anomalyType === "duplicate_content_near";
    const isExact = (anomaly: EditorialStructuralAnomaly) => anomaly.anomalyType === "duplicate_content_exact";
    const pairOf = (anomaly: EditorialStructuralAnomaly) => [
      anomaly.details.leftChapterNumber,
      anomaly.details.rightChapterNumber,
    ];
    const byKey = (left: EditorialStructuralAnomaly, right: EditorialStructuralAnomaly) =>
      left.anomalyKey.localeCompare(right.anomalyKey);
    const full = evaluateEditorialStructuralAnomalies({ episodeNumber: "304-306", tabs }).anomalies;
    const byPivots = (...pivots: string[]) =>
      evaluateEditorialStructuralAnomalies({ episodeNumber: "304-306", tabs, nearIdenticalPivots: new Set(pivots) }).anomalies;

    expect(full.filter(isNear).map(pairOf)).toEqual([
      ["304", "305"],
      ["305", "306"],
    ]);
    // Only the pairs that start at a pivot.
    expect(byPivots("304").filter(isNear).map(pairOf)).toEqual([["304", "305"]]);
    expect(byPivots("305").filter(isNear).map(pairOf)).toEqual([["305", "306"]]);
    expect(byPivots("306").filter(isNear)).toEqual([]);
    // Identical text is compared for every pair whatever the pivots.
    expect(byPivots("305").filter(isExact)).toEqual(full.filter(isExact));
    // Nothing else differs, and the windows together are the full comparison.
    expect([...byPivots("304"), ...byPivots("305")].filter(isNear).sort(byKey)).toEqual(full.filter(isNear).sort(byKey));
    expect(byPivots("306").filter(anomaly => !isNear(anomaly))).toEqual(full.filter(anomaly => !isNear(anomaly)));
  });

  it("detects contained duplicates like 366/367 even when one chapter has substantial extra text", () => {
    const shared =
      "เดรคยืนยันอีกครั้งว่าตนขาดฝีปากอันยอดเยี่ยม หลังจัดการซูซาคุ เดรคก็กลับไปข้างสเตลลา ทั้งสเตลลากับคางุระต่างเอาชนะคู่ต่อสู้ของตนแล้ว พลังควบคุมกระดูกถูกพลังมังกรบดขยี้ ".repeat(
        10
      );
    const extra =
      "จากนั้นเรื่องราวดำเนินต่อไปยังเหตุการณ์อีกช่วงหนึ่งซึ่งมีรายละเอียดใหม่จำนวนมาก ".repeat(
        14
      );
    const similarity = editorialDuplicateSimilarity(shared, shared + extra);
    expect(similarity.containment).toBeGreaterThanOrEqual(0.95);

    const result = evaluateEditorialStructuralAnomalies({
      tabs: [
        tab({
          sourceTabId: "366",
          tabOrder: 15,
          chapterNumber: "366",
          paragraphs: ["บทที่ 366", shared, "จบตอน"],
        }),
        tab({
          sourceTabId: "367",
          tabOrder: 16,
          chapterNumber: "367",
          paragraphs: ["บทที่ 367", shared + extra, "จบตอน"],
        }),
      ],
      episodeNumber: "351-400",
    });
    expect(
      result.anomalies.some(
        row =>
          row.anomalyType === "duplicate_content_near" &&
          Number(row.details.containment) >= 0.95
      )
    ).toBe(true);
  });

  it("keeps ordinary distinct chapters out of duplicate warnings", () => {
    const a =
      "ตัวละครเดินทางเข้าสู่เมืองหลวงและเริ่มการแข่งขันกับเหล่าจอมเวท ".repeat(12);
    const b =
      "กองเรือออกสู่ทะเลพร้อมเผชิญพายุและค้นหาเกาะลึกลับแห่งใหม่ ".repeat(12);
    const result = evaluateEditorialStructuralAnomalies({
      tabs: [
        tab({
          sourceTabId: "a",
          tabOrder: 0,
          chapterNumber: "1",
          paragraphs: ["บทที่ 1", a, "จบตอน"],
        }),
        tab({
          sourceTabId: "b",
          tabOrder: 1,
          chapterNumber: "2",
          paragraphs: ["บทที่ 2", b, "จบตอน"],
        }),
      ],
      episodeNumber: "1-2",
    });
    expect(
      result.anomalies.filter(row =>
        row.anomalyType.startsWith("duplicate_content")
      )
    ).toHaveLength(0);
  });
});

  it("IPE-060B B. exact canonical source-note tab is accepted, not a blocking anomaly", () => {
    const result = evaluateEditorialStructuralAnomalies({
      episodeNumber: "205",
      tabs: [
        tab({
          sourceTabId: "note",
          tabOrder: 0,
          chapterNumber: "205",
          chapterTitle: "หมายเหตุจากต้นฉบับ",
          tabTitle: "หมายเหตุจากต้นฉบับ",
          paragraphs: ["หมายเหตุจากต้นฉบับ", "จบตอน"],
        }),
      ],
    });
    expect(result.anomalies).toHaveLength(0);
    expect(result.summary.blockingAnomalyCount).toBe(0);
    expect(result.summary.counts.source_note_only).toBe(0);
  });

  it("IPE-064R3 C. numbered heading with source note is accepted, not a blocking anomaly", () => {
    // Supersedes the IPE-060B "keeps the original blocking behavior" pin:
    // a chapter whose heading is "บทที่ NN หมายเหตุจากต้นฉบับ" with only
    // note lines (+ optional legacy end marker) is an intentional
    // non-narrative chapter and must not block QC.
    const result = evaluateEditorialStructuralAnomalies({
      episodeNumber: "138",
      tabs: [
        tab({
          sourceTabId: "note",
          tabOrder: 0,
          chapterNumber: "138",
          chapterTitle: "หมายเหตุจากต้นฉบับ",
          tabTitle: "บทที่ 138 หมายเหตุจากต้นฉบับ",
          paragraphs: ["บทที่ 138 หมายเหตุจากต้นฉบับ", "จบตอน"],
        }),
      ],
    });
    expect(result.anomalies).toHaveLength(0);
    expect(result.summary.blockingAnomalyCount).toBe(0);
    expect(result.summary.counts.source_note_only).toBe(0);
  });

  it("IPE-064R3 C2. numbered source-note heading without a legacy end marker is accepted too", () => {
    // New builds stop appending จบตอน to source-note chapters — the
    // acceptance must not depend on the end marker being present.
    const result = evaluateEditorialStructuralAnomalies({
      episodeNumber: "138",
      tabs: [
        tab({
          sourceTabId: "note",
          tabOrder: 0,
          chapterNumber: "138",
          chapterTitle: "หมายเหตุจากต้นฉบับ",
          tabTitle: "บทที่ 138 หมายเหตุจากต้นฉบับ",
          paragraphs: ["บทที่ 138 หมายเหตุจากต้นฉบับ", "หมายเหตุจากต้นฉบับ"],
        }),
      ],
    });
    expect(result.anomalies).toHaveLength(0);
    expect(result.summary.blockingAnomalyCount).toBe(0);
    expect(result.summary.counts.source_note_only).toBe(0);
  });

  it("IPE-060B D. near-miss spelling หมายเหตุต้นฉบับ keeps the original behavior", () => {
    const result = evaluateEditorialStructuralAnomalies({
      episodeNumber: "7",
      tabs: [
        tab({
          sourceTabId: "note",
          tabOrder: 0,
          chapterNumber: "7",
          chapterTitle: "หมายเหตุต้นฉบับ",
          tabTitle: "หมายเหตุต้นฉบับ",
          paragraphs: ["หมายเหตุต้นฉบับ", "จบตอน"],
        }),
      ],
    });
    expect(result.summary.counts.source_note_only).toBe(1);
    expect(result.summary.blockingAnomalyCount).toBe(1);
  });

  it("IPE-060B G. whitespace-variant note spelling is NOT exempt and stays ordinary content", () => {
    // IPE-060R2 review pin: normalizeForShape collapses whitespace runs but
    // keeps a single space, so "หมายเหตุ จากต้นฉบับ" cannot equal the
    // space-free accepted constant — the exception must stay exact. The
    // resulting "no anomaly" outcome comes from the tab being ordinary
    // content (the broad SOURCE_NOTE_RE never matched spaced spellings,
    // before IPE-060B as well), not from the exact-note exemption.
    expect(isExactAcceptedSourceNote("  หมายเหตุ  จากต้นฉบับ  ")).toBe(false);
    expect(isExactAcceptedSourceNote("หมายเหตุจากต้นฉบับ")).toBe(true);
    const result = evaluateEditorialStructuralAnomalies({
      episodeNumber: "205",
      tabs: [
        tab({
          sourceTabId: "note",
          tabOrder: 0,
          chapterNumber: "205",
          chapterTitle: "  หมายเหตุ  จากต้นฉบับ  ",
          tabTitle: "  หมายเหตุ  จากต้นฉบับ  ",
          paragraphs: ["  หมายเหตุ   จากต้นฉบับ  "],
        }),
      ],
    });
    expect(result.anomalies).toHaveLength(0);
    expect(result.summary.blockingAnomalyCount).toBe(0);
  });

describe("IPE-060R1 — Thai numeral normalization interaction", () => {
  it("classifies upstream-normalized Thai-digit content identically to Arabic digits", () => {
    // Draft pipeline normalizes ๑๒๓ -> 123 before structural evaluation,
    // so Thai-digit source text must classify exactly like Arabic text.
    const thai = evaluateEditorialStructuralAnomalies({
      episodeNumber: "1-2",
      tabs: [
        tab({ sourceTabId: "t1", tabOrder: 0, chapterNumber: "1", paragraphs: ["บทที่ 1 จุดเริ่มต้น", "เนื้อหา", "จบตอน"] }),
        tab({ sourceTabId: "t2", tabOrder: 1, chapterNumber: "2", paragraphs: ["บทที่ 2 ต่อ", "เนื้อหา", "จบตอน"] }),
      ],
    });
    const arabic = evaluateEditorialStructuralAnomalies({
      episodeNumber: "1-2",
      tabs: [
        tab({ sourceTabId: "t1", tabOrder: 0, chapterNumber: "1", paragraphs: ["บทที่ 1 จุดเริ่มต้น", "เนื้อหา", "จบตอน"] }),
        tab({ sourceTabId: "t2", tabOrder: 1, chapterNumber: "2", paragraphs: ["บทที่ 2 ต่อ", "เนื้อหา", "จบตอน"] }),
      ],
    });
    expect(thai.summary.anomalyCount).toBe(arabic.summary.anomalyCount);
    expect(thai.summary.blockingAnomalyCount).toBe(arabic.summary.blockingAnomalyCount);
    expect(thai.anomalies).toHaveLength(0);
  });

  it("digit suffix after the source note does not widen the exact-note exception", () => {
    const result = evaluateEditorialStructuralAnomalies({
      episodeNumber: "7",
      tabs: [
        tab({
          sourceTabId: "note",
          tabOrder: 0,
          chapterNumber: "7",
          chapterTitle: "หมายเหตุจากต้นฉบับ ๑๒๓",
          tabTitle: "หมายเหตุจากต้นฉบับ ๑๒๓",
          paragraphs: ["หมายเหตุจากต้นฉบับ ๑๒๓", "จบตอน"],
        }),
      ],
    });
    // ๑๒๓ normalizes to 123 but the row text is no longer the EXACT note,
    // so the accepted-source-note exception must not silently apply.
    expect(result.summary.counts.source_note_only).toBe(1);
  });
});
