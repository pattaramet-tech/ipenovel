import { describe, expect, it } from "vitest";
import {
  buildMergeFingerprint,
  comparePackages,
  decideMergeProtection,
  evaluatePackageMerge,
  extractHeadings,
  labelBounds,
  labelMatchesHeadings,
  ownershipEffect,
  readChapters,
  sha256Text,
  type MergeEvaluationInput,
  type PackageCoverage,
  type PackageRowInput,
} from "./packageMerge.domain";

/**
 * IPE-PACK-MERGE-01/02 - the decision layer, with no database. The fixture is
 * the real case: OLD "9451 - 9500" whose text really holds headings 451..500,
 * and NEW "451 - 500" holding the same fifty chapters.
 */

function packContent(from = 451, count = 50): string {
  return Array.from({ length: count }, (_, i) => `บทที่ ${from + i} การทดสอบ\nเนื้อหาสำหรับการทดสอบ ${from + i}`).join("\n\n");
}

/** A package text of exactly these chapters: "บทที่ <number> ทดสอบ" over the body. */
function textOf(...entries: Array<[number, string]>): string {
  return entries.map(([number, body]) => `บทที่ ${number} ทดสอบ\n${body}`).join("\n\n");
}

const NOW = new Date("2026-12-22T10:00:00.000Z");

function pack(overrides: Partial<PackageRowInput> = {}): PackageRowInput {
  return {
    id: 1,
    novelId: 7,
    episodeNumber: "451 - 500",
    title: "แพ็ก 451 - 500",
    price: "30.00",
    isFree: false,
    isPublished: true,
    saleMode: "package",
    fileUrl: null,
    content: packContent(),
    updatedAt: NOW,
    ...overrides,
  };
}

function input(overrides: Partial<MergeEvaluationInput> = {}): MergeEvaluationInput {
  return {
    source: pack({ id: 10, episodeNumber: "9451 - 9500", title: "แพ็กเก่า", price: "9999.00" }),
    target: pack({ id: 20 }),
    mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
    owners: { source: { order: [1, 2], wallet: [3], gift: [4] }, target: { order: [2, 5], wallet: [], gift: [] } },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
    merges: { sourceActive: false, targetActive: false },
    otherPacks: [],
    ...overrides,
  };
}

const codes = (issues: Array<{ code: string }>) => issues.map((issue) => issue.code);

describe("extractHeadings - the real headings of a package text", () => {
  it("reads the fifty Thai headings the way the reader TOC does, in order", () => {
    const headings = extractHeadings(packContent());
    expect(headings.numbers).toHaveLength(50);
    expect(headings.first).toBe("451");
    expect(headings.last).toBe("500");
    expect(headings.min).toBe(451);
    expect(headings.max).toBe(500);
    expect(headings.allIntegers).toBe(true);
  });

  it("tolerates a byte-order mark and zero padding; a text without headings has none", () => {
    expect(extractHeadings("\uFEFFบทที่ 0451 แรก\nเนื้อเรื่อง").numbers).toEqual(["451"]);
    expect(extractHeadings("เนื้อเรื่องล้วน ๆ ไม่มีหัวบท").numbers).toEqual([]);
    expect(extractHeadings(null).numbers).toEqual([]);
  });
});

describe("readChapters - the chapters of a package text", () => {
  it("pairs every heading with the text after it, up to the next heading, whitespace-normalized", () => {
    const { headings, chapters } = readChapters("\uFEFFบทที่ 0451 ชื่อบท\n เนื้อหา  บทแรก\r\n\r\nบรรทัดที่สอง \nบทที่ 452\nเนื้อหาบทสอง");
    expect(headings.numbers).toEqual(["451", "452"]);
    // The heading line (its title included) is not part of the body; the last chapter runs to the end.
    expect(chapters).toEqual([
      { number: "451", body: "เนื้อหา บทแรก บรรทัดที่สอง" },
      { number: "452", body: "เนื้อหาบทสอง" },
    ]);
  });

  it("reads a heading-shaped line as prose when told to, and keeps it inside its chapter", () => {
    const text = "บทที่ 451\nเนื้อหา\n#26\nข้อความต่อจากบทเดิม\nบทที่ 452\nเนื้อหาสอง";
    expect(readChapters(text).headings.numbers).toEqual(["451", "26", "452"]);
    // Line 2 is the "#26" marker (0-based).
    const { headings, chapters } = readChapters(text, new Set([2]));
    expect(headings.numbers).toEqual(["451", "452"]);
    expect(chapters[0]).toEqual({ number: "451", body: "เนื้อหา #26 ข้อความต่อจากบทเดิม" });
  });

  it("a chapter whose heading is followed by nothing but blank lines has an empty body", () => {
    expect(readChapters("บทที่ 451 ทดสอบ\n\n  \nบทที่ 452 ทดสอบ\nจบ").chapters.map((chapter) => chapter.body)).toEqual(["", "จบ"]);
  });
});

describe("labelBounds / labelMatchesHeadings", () => {
  it("parses a numeric range and nothing else", () => {
    expect(labelBounds("451 - 500")).toEqual({ start: 451, end: 500 });
    expect(labelBounds("บทที่ 0451 - 500")).toEqual({ start: 451, end: 500 });
    expect(labelBounds("451")).toBeNull();
    expect(labelBounds("แพ็กพิเศษ")).toBeNull();
    expect(labelBounds("500 - 451")).toBeNull();
  });

  it("a label agrees with its text only when the range and the chapter count both match", () => {
    expect(labelMatchesHeadings(labelBounds("451 - 500"), extractHeadings(packContent()))).toBe(true);
    // The retired duplicate: the label says something else than the text holds.
    expect(labelMatchesHeadings(labelBounds("9451 - 9500"), extractHeadings(packContent()))).toBe(false);
    // "451 - 500" over 49 chapters announces a chapter that is not there.
    expect(labelMatchesHeadings(labelBounds("451 - 500"), extractHeadings(packContent(451, 49)))).toBe(false);
    expect(labelMatchesHeadings(null, extractHeadings(packContent()))).toBe(false);
  });
});

describe("comparePackages", () => {
  it("the renamed duplicate compares as the same package", () => {
    const comparison = comparePackages(pack({ id: 10, episodeNumber: "9451 - 9500" }), pack({ id: 20 }));
    expect(comparison.headingSetsIdentical).toBe(true);
    expect(comparison.headingOrderIdentical).toBe(true);
    expect(comparison.contentIdentical).toBe(true);
    expect(comparison.missingInTarget).toEqual([]);
    expect(comparison.extraInTarget).toEqual([]);
    expect(comparison.sourceLabelMatchesHeadings).toBe(false);
    expect(comparison.targetLabelMatchesHeadings).toBe(true);
    expect(comparison.sourceContentSha256).toBe(comparison.targetContentSha256);
  });

  it("same headings with corrected prose is reported, not confused with a different package", () => {
    const corrected = pack({ id: 20, content: packContent().replace("การทดสอบ 455", "การทดสอบที่แก้แล้ว") });
    const comparison = comparePackages(pack({ id: 10 }), corrected);
    expect(comparison.headingSetsIdentical).toBe(true);
    expect(comparison.contentIdentical).toBe(false);
    expect(comparison.contentIdenticalIgnoringWhitespace).toBe(false);
  });

  it("whitespace-only differences are not content differences", () => {
    const reflowed = pack({ id: 20, content: packContent().replace(/\n/g, "\r\n") + "\n\n" });
    const comparison = comparePackages(pack({ id: 10 }), reflowed);
    expect(comparison.contentIdentical).toBe(false);
    expect(comparison.contentIdenticalIgnoringWhitespace).toBe(true);
  });

  it("a package with other chapters is a different package", () => {
    const comparison = comparePackages(pack({ id: 10 }), pack({ id: 20, content: packContent(452, 50) }));
    expect(comparison.headingSetsIdentical).toBe(false);
    expect(comparison.missingInTarget).toEqual(["451"]);
    expect(comparison.extraInTarget).toEqual(["501"]);
  });
});

describe("evaluatePackageMerge - the renamed duplicate", () => {
  const evaluation = evaluatePackageMerge(input());

  it("may be merged: the fifty real headings decide, the wrong label on the way out is only reported", () => {
    expect(evaluation.blockers).toEqual([]);
    expect(evaluation.warnings.map((warning) => warning.code)).toEqual(["SOURCE_LABEL_MISMATCH", "PRICE_DIFFERS"]);
    expect(evaluation.comparison?.headingCount).toEqual({ source: 50, target: 50 });
  });

  it("counts who gains what without granting anybody twice", () => {
    // Source owners 1,2,3,4; 2 already owns the target as well.
    expect(evaluation.effect).toMatchObject({
      source: { orders: 2, wallet: 1, gifts: 1, totalOwners: 4 },
      target: { orders: 2, wallet: 0, gifts: 0, totalOwners: 2 },
      overlap: 1,
      newRights: 3,
    });
    expect(evaluation.effect?.overlapIds).toEqual([2]);
  });

  it("a reader holding the source through two channels is one owner, and so is the overlap", () => {
    const effect = ownershipEffect({ order: [1, 1, 2], wallet: [2], gift: [1] }, { order: [1], wallet: [1], gift: [] });
    expect(effect.source.totalOwners).toBe(2);
    expect(effect.overlap).toBe(1);
    expect(effect.newRights).toBe(1);
  });

  // IPE-PACK-MERGE-02: the same fifty chapters under the same numbers. Nothing
  // to affirm beyond the acknowledgement.
  it("is covered as the same chapters, paired one by one, and calls for no affirmation", () => {
    expect(evaluation.coverage).toMatchObject({
      mode: "same",
      requiresExpansionConfirmation: false,
      requiresContentConfirmation: false,
      missing: [],
      extra: [],
    });
    expect(evaluation.coverage?.matches).toHaveLength(50);
    expect(evaluation.coverage?.matches[0]).toEqual({ source: "451", target: "451", bodyEqual: true });
    expect(evaluation.coverage?.matches.every((match) => match.bodyEqual)).toBe(true);
    expect(codes(evaluation.warnings)).not.toContain("CONTENT_DIFFERS");
  });
});

describe("evaluatePackageMerge - fails closed", () => {
  const blockedWith = (overrides: Partial<MergeEvaluationInput>, ...expected: string[]) => {
    const evaluation = evaluatePackageMerge(input(overrides));
    for (const code of expected) expect(evaluation.blockers.map((b) => b.code), code).toContain(code);
    return evaluation;
  };

  it("a draft on either side", () => {
    blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", isPublished: false }) }, "SOURCE_NOT_PUBLISHED");
    blockedWith({ target: pack({ id: 20, isPublished: false }) }, "TARGET_NOT_PUBLISHED");
  });

  it("missing or blank content on either side", () => {
    blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", content: null }) }, "SOURCE_MISSING_CONTENT");
    blockedWith({ target: pack({ id: 20, content: "  \n " }) }, "TARGET_MISSING_CONTENT");
  });

  it("a text without parseable headings proves nothing", () => {
    const noSourceHeadings = blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", content: "เนื้อเรื่องไม่มีหัวบท" }) }, "SOURCE_NO_HEADINGS");
    blockedWith({ target: pack({ id: 20, content: "เนื้อเรื่องไม่มีหัวบท" }) }, "TARGET_NO_HEADINGS");
    // Said once: there are no chapters whose absence could be reported.
    expect(codes(noSourceHeadings.blockers)).toEqual(["SOURCE_NO_HEADINGS"]);
    expect(noSourceHeadings.coverage).toMatchObject({ mode: "unverified", missing: [] });
  });

  // IPE-PACK-MERGE-02: a target with MORE chapters is no longer refused for
  // that alone. It is an expansion while every original chapter is proven
  // present under its own number with an equal body, and it is still refused
  // the moment one of them is not.
  it("a target holding every original chapter plus more is an expansion that calls for its affirmation", () => {
    // Under the label its fifty-one real headings announce.
    const expanded = evaluatePackageMerge(input({ target: pack({ id: 20, episodeNumber: "451 - 501", content: packContent(451, 51) }) }));
    expect(expanded.blockers).toEqual([]);
    expect(expanded.coverage).toMatchObject({
      mode: "expanded",
      requiresExpansionConfirmation: true,
      requiresContentConfirmation: false,
      missing: [],
      extra: ["501"],
    });
    expect(expanded.coverage?.matches).toHaveLength(50);
    expect(expanded.coverage?.matches.every((match) => match.source === match.target && match.bodyEqual)).toBe(true);

    // The source may be the shorter one just the same: all of its chapters are held.
    const shorterSource = evaluatePackageMerge(
      input({ source: pack({ id: 10, episodeNumber: "9451 - 9500", content: packContent(451, 49) }) })
    );
    expect(shorterSource.blockers).toEqual([]);
    expect(shorterSource.coverage).toMatchObject({ mode: "expanded", requiresExpansionConfirmation: true });
    expect(shorterSource.coverage?.extra).toEqual(["500"]);
  });

  it("an expansion is still refused when a label, or an original chapter's text, is not right", () => {
    // The same fifty-one chapters under a label that announces only fifty: a mislabeled survivor.
    const mislabeled = blockedWith({ target: pack({ id: 20, content: packContent(451, 51) }) }, "TARGET_LABEL_MISMATCH");
    expect(codes(mislabeled.blockers)).toEqual(["TARGET_LABEL_MISMATCH"]);

    // Chapter 455 of the target is not the text the source's readers bought.
    const edited = packContent(451, 51).replace("การทดสอบ 455", "การทดสอบที่แก้แล้ว");
    const unproven = blockedWith({ target: pack({ id: 20, episodeNumber: "451 - 501", content: edited }) }, "HEADING_MISMATCH");
    expect(codes(unproven.blockers)).toEqual(["HEADING_MISMATCH"]);
    expect(unproven.blockers[0].detail).toMatchObject({ reason: "body_differs", changed: ["455"] });
    // Nothing to affirm: an affirmation only ever covers the same range.
    expect(unproven.coverage).toMatchObject({ mode: "unverified", requiresExpansionConfirmation: false, requiresContentConfirmation: false });
    expect(codes(unproven.warnings)).not.toContain("CONTENT_DIFFERS");
  });

  it("a target that does not hold the source's chapters", () => {
    const shifted = blockedWith(
      { target: pack({ id: 20, episodeNumber: "452 - 501", content: packContent(452, 50) }) },
      "HEADING_MISMATCH"
    );
    expect(shifted.blockers[0].detail).toMatchObject({ reason: "missing" });
    expect(shifted.coverage).toMatchObject({ mode: "unverified", missing: ["451"], extra: ["501"] });
  });

  it("the same numbers over wholly other text is still the same range: every chapter is listed, and all of it must be affirmed", () => {
    const other = evaluatePackageMerge(
      input({ target: pack({ id: 20, content: textOf(...Array.from({ length: 50 }, (_, i) => [451 + i, `บทอื่น ${451 + i}`] as [number, string])) }) })
    );
    // Nothing is missing and nothing is waived: this is the explicit review path.
    expect(other.blockers).toEqual([]);
    expect(other.coverage).toMatchObject({ mode: "same", requiresContentConfirmation: true, requiresExpansionConfirmation: false, missing: [] });
    expect(other.warnings.find((w) => w.code === "CONTENT_DIFFERS")?.detail).toMatchObject({ chapters: expect.arrayContaining(["451", "500"]), count: 50 });
  });

  it("the same chapters with edited prose is reviewable: shown chapter by chapter, affirmed explicitly", () => {
    const edited = evaluatePackageMerge(input({ target: pack({ id: 20, content: packContent().replace("การทดสอบ 455", "การทดสอบที่แก้แล้ว") }) }));
    expect(edited.blockers).toEqual([]);
    expect(edited.coverage).toMatchObject({
      mode: "same",
      requiresContentConfirmation: true,
      requiresExpansionConfirmation: false,
      missing: [],
      extra: [],
    });
    expect(edited.coverage?.matches.filter((match) => !match.bodyEqual)).toEqual([{ source: "455", target: "455", bodyEqual: false }]);
    const warning = edited.warnings.find((w) => w.code === "CONTENT_DIFFERS");
    expect(warning?.detail).toMatchObject({ chapters: ["455"], count: 1 });
    expect(warning?.message).toContain("455");
  });

  it("a target chapter demonstrably holding ANOTHER chapter's text is not an edit to affirm", () => {
    const [A, B, C] = ["เนื้อหา ของบทแรก", "เนื้อหา ของบทกลาง", "เนื้อหา ของบทสุดท้าย"];
    const source = pack({ id: 10, episodeNumber: "9451 - 9453", content: textOf([451, A], [452, B], [453, C]) });
    const against = (content: string) => evaluatePackageMerge(input({ source, target: pack({ id: 20, episodeNumber: "451 - 453", content }) }));

    // Two chapters trade places.
    const swapped = against(textOf([451, B], [452, A], [453, C]));
    expect(codes(swapped.blockers)).toEqual(["HEADING_MISMATCH"]);
    expect(swapped.blockers[0].detail).toMatchObject({ reason: "swapped", swapped: ["451", "452"] });
    expect(swapped.coverage).toMatchObject({ mode: "unverified", requiresContentConfirmation: false });

    // A chapter gone and the rest shifted up: 452 now carries 453's text.
    expect(against(textOf([451, A], [452, C], [453, "เนื้อหาที่เพิ่มเข้ามา"])).blockers[0].detail).toMatchObject({
      reason: "swapped",
      swapped: ["452"],
    });

    // 452 replaced by a second copy of 451.
    expect(against(textOf([451, A], [452, A], [453, C])).blockers[0].detail).toMatchObject({ reason: "swapped", swapped: ["452"] });

    // An honest correction of 452 alone is not a swap.
    expect(against(textOf([451, A], [452, "เนื้อหา บทกลาง ฉบับแก้ไข"], [453, C])).blockers).toEqual([]);
  });

  it("a chapter with a heading but no text cannot stand in for a chapter on either side", () => {
    const sourceEmpty = blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", content: packContent().replace("เนื้อหาสำหรับการทดสอบ 455", "") }) }, "EMPTY_SOURCE_CHAPTER");
    expect(sourceEmpty.blockers.find((b) => b.code === "EMPTY_SOURCE_CHAPTER")?.detail).toEqual({ chapter: "455" });

    const targetEmpty = blockedWith({ target: pack({ id: 20, content: packContent().replace("เนื้อหาสำหรับการทดสอบ 455", "") }) }, "EMPTY_TARGET_CHAPTER");
    expect(codes(targetEmpty.blockers)).toEqual(["EMPTY_TARGET_CHAPTER"]);
    expect(targetEmpty.blockers[0].detail).toEqual({ chapter: "455" });
    // The missing text is not also offered as a prose difference to affirm.
    expect(targetEmpty.coverage).toMatchObject({ mode: "same", requiresContentConfirmation: false });
    expect(codes(targetEmpty.warnings)).not.toContain("CONTENT_DIFFERS");
  });

  it("a mislabeled target is a blocker; the identical wrong label on the source stays a warning", () => {
    blockedWith({ target: pack({ id: 20, episodeNumber: "450 - 500" }) }, "TARGET_LABEL_MISMATCH");
    blockedWith({ target: pack({ id: 20, episodeNumber: "แพ็กพิเศษ" }) }, "TARGET_LABEL_MISMATCH");
    const sourceMislabeled = evaluatePackageMerge(input({ source: pack({ id: 10, episodeNumber: "9450 - 9500" }) }));
    expect(sourceMislabeled.blockers).toEqual([]);
    expect(codes(sourceMislabeled.warnings)).toContain("SOURCE_LABEL_MISMATCH");
  });

  it("same episode, other novel, or not a package", () => {
    expect(codes(evaluatePackageMerge(input({ target: pack({ id: 10 }) })).blockers)).toContain("SAME_EPISODE");
    blockedWith({ target: pack({ id: 20, novelId: 8 }) }, "NOVEL_MISMATCH");
    blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", saleMode: "chapter" }) }, "SOURCE_NOT_PACKAGE");
    blockedWith({ target: pack({ id: 20, saleMode: "chapter" }) }, "TARGET_NOT_PACKAGE");
    blockedWith({ source: null }, "SOURCE_MISSING");
    blockedWith({ target: null }, "TARGET_MISSING");
  });

  it("chapter mappings that would take chapters away from source owners", () => {
    blockedWith({ mappings: { source: [101, 102], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false } }, "UNSAFE_MAPPINGS");
    blockedWith({ mappings: { source: [101], target: [103], sourceMappedAsChapter: false, targetMappedAsChapter: false } }, "UNSAFE_MAPPINGS");
    blockedWith({ mappings: { source: [], target: [], sourceMappedAsChapter: true, targetMappedAsChapter: false } }, "UNSAFE_MAPPINGS");
    // The same chapter rows on both sides keep every right.
    expect(
      evaluatePackageMerge(input({ mappings: { source: [102, 101], target: [101, 102], sourceMappedAsChapter: false, targetMappedAsChapter: false } })).blockers
    ).toEqual([]);
  });

  it("commerce still in flight on the source", () => {
    blockedWith({ commerce: { pendingOrders: 1, pendingUpgrades: 0, cartLines: 0 } }, "PENDING_ORDERS");
    blockedWith({ commerce: { pendingOrders: 0, pendingUpgrades: 2, cartLines: 0 } }, "PENDING_UPGRADES");
    // A stale cart line is not money in flight: reported, never a blocker.
    const cart = evaluatePackageMerge(input({ commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 3 } }));
    expect(cart.blockers).toEqual([]);
    expect(codes(cart.warnings)).toContain("CART_LINES");
  });

  it("chains and cycles: neither package may already take part in an active merge", () => {
    blockedWith({ merges: { sourceActive: true, targetActive: false } }, "SOURCE_ALREADY_MERGED");
    blockedWith({ merges: { sourceActive: false, targetActive: true } }, "TARGET_ALREADY_MERGED");
  });

  it("another package with an overlapping label is reported and left alone", () => {
    const evaluation = evaluatePackageMerge(input({ otherPacks: [{ id: 30, episodeNumber: "491 - 540" }, { id: 40, episodeNumber: "501 - 550" }] }));
    expect(evaluation.blockers).toEqual([]);
    const warning = evaluation.warnings.find((w) => w.code === "OTHER_PACKS_OVERLAP");
    expect(warning?.detail).toMatchObject({ episodeIds: [30], count: 1 });
  });

  it("warnings carry no package text - and neither does the coverage nor a blocker", () => {
    const { warnings, blockers, coverage } = evaluatePackageMerge(input());
    for (const issue of [...warnings, ...blockers]) {
      expect(JSON.stringify(issue)).not.toContain("เนื้อหาสำหรับการทดสอบ");
    }
    expect(JSON.stringify(coverage)).not.toContain("เนื้อหาสำหรับการทดสอบ");
    // Every number list is complete: fifty pairs for fifty chapters.
    expect(coverage?.matches).toHaveLength(50);
  });

  // IPE-PACK-MERGE-02: a warning that overstates what was found sends the
  // administrator looking for a problem that is not there.
  it("does not call a reflowed text different content, and no longer warns of a reorder it refuses anyway", () => {
    const reflowed = packContent().replace(/\n/g, "\r\n") + "\n\n";
    const evaluation = evaluatePackageMerge(input({ target: pack({ id: 20, content: reflowed }) }));
    expect(evaluation.blockers).toEqual([]);
    expect(evaluation.comparison?.contentIdentical).toBe(false);
    expect(evaluation.coverage).toMatchObject({ mode: "same", requiresContentConfirmation: false });
    expect(codes(evaluation.warnings)).toEqual(["SOURCE_LABEL_MISMATCH", "PRICE_DIFFERS"]);

    // Same set of chapters in another order is not consecutive, and is a blocker - not a notice.
    const reordered = evaluatePackageMerge(input({ target: pack({ id: 20, content: textOf([451, "เนื้อหาหนึ่ง"], [453, "เนื้อหาสาม"], [452, "เนื้อหาสอง"]) }) }));
    expect(codes(reordered.blockers)).toContain("INVALID_SEQUENCE");
    expect(reordered.warnings.map((warning) => warning.code)).not.toContain("HEADING_ORDER_DIFFERS");
  });

  it("says which package's chapter numbers are out of order", () => {
    const irregular = packContent(451, 49) + "\n\nบทที่ 455 ซ้ำ\nเนื้อหาซ้ำ";
    const source = blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", content: irregular }) }, "INVALID_SEQUENCE");
    const blocker = source.blockers.find((b) => b.code === "INVALID_SEQUENCE");
    expect(blocker?.message).toContain("แพ็กต้นทาง");
    expect(blocker?.message).not.toContain("ปลายทาง");
    expect(blocker?.detail).toEqual({ source: true, target: false, episodeIds: [10] });

    const target = blockedWith({ target: pack({ id: 20, content: irregular }) }, "INVALID_SEQUENCE");
    expect(target.blockers.find((b) => b.code === "INVALID_SEQUENCE")?.detail).toEqual({ source: false, target: true, episodeIds: [20] });

    const both = evaluatePackageMerge(input({ source: pack({ id: 10, episodeNumber: "9451 - 9500", content: irregular }), target: pack({ id: 20, content: irregular }) }));
    expect(both.blockers.find((b) => b.code === "INVALID_SEQUENCE")).toMatchObject({
      message: expect.stringContaining("ทั้งสองแพ็ก"),
      detail: { source: true, target: true, episodeIds: [10, 20] },
    });
  });
});

describe("buildMergeFingerprint - binds exactly what was confirmed", () => {
  const row = (id: number) => ({
    id,
    episodeNumber: id === 10 ? "9451 - 9500" : "451 - 500",
    title: `แพ็ก ${id}`,
    price: id === 10 ? "9999.00" : "30.00",
    isFree: false,
    isPublished: true,
    saleMode: "package",
    updatedAt: NOW.getTime(),
    contentSha256: sha256Text(packContent()),
  });
  /** A fresh copy each time: a test that patches one list must not leak into the next. */
  const sameCoverage = (): PackageCoverage => ({
    mode: "same",
    requiresExpansionConfirmation: false,
    requiresContentConfirmation: false,
    matches: Array.from({ length: 50 }, (_, i) => ({ source: String(451 + i), target: String(451 + i), bodyEqual: true })),
    missing: [],
    extra: [],
  });
  const base = () => ({
    actorAdminId: 99,
    novelId: 7,
    source: row(10),
    target: row(20),
    mappings: { source: [5, 6], target: [6, 5] },
    owners: {
      source: { order: [2, 1], wallet: [3], gift: [] },
      target: { order: [2, 5], wallet: [], gift: [] },
      overlap: [2],
    },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
    editorial: { stages: 0, publishItems: 0 },
    coverage: sameCoverage(),
  });

  it("is stable across input order and 64 hex characters", () => {
    const a = buildMergeFingerprint(base());
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(buildMergeFingerprint({ ...base(), editorial: { stages: 1, publishItems: 0 } })).not.toBe(a);
    const reordered = base();
    reordered.owners.source.order = [1, 2];
    reordered.owners.target.order = [5, 2];
    reordered.mappings.source = [6, 5];
    expect(buildMergeFingerprint(reordered)).toBe(a);
    // The lists of the coverage are part of what was shown, so their ORDER is bound like any other fact.
    const coverageReordered = base();
    coverageReordered.coverage.matches.reverse();
    expect(buildMergeFingerprint(coverageReordered)).not.toBe(a);
  });

  it("moves with anything the administrator saw or confirmed", () => {
    const a = buildMergeFingerprint(base());
    const changed = (patch: (b: ReturnType<typeof base>) => void) => {
      const next = base();
      patch(next);
      expect(buildMergeFingerprint(next), "fingerprint must change").not.toBe(a);
    };
    changed((b) => { b.actorAdminId = 100; });
    changed((b) => { b.source.contentSha256 = "0".repeat(64); });
    changed((b) => { b.source.updatedAt = NOW.getTime() + 1; });
    changed((b) => { b.target.price = "25.00"; });
    changed((b) => { b.owners.source.order.push(7); });
    // A reader who buys the target after the preview changes the overlap picture.
    changed((b) => { b.owners.target.order.push(8); });
    changed((b) => { b.owners.overlap = [2, 3]; });
    changed((b) => { b.mappings.source = [5]; });
    changed((b) => { b.commerce.pendingUpgrades = 1; });
  });

  // IPE-PACK-MERGE-02: the two affirmations are about the coverage, so the
  // coverage is bound with everything else - a preview of one coverage is
  // never executed against another, whatever was ticked.
  it("moves with the coverage: its mode, which chapter paired with which, whose prose differed, what came extra", () => {
    const a = buildMergeFingerprint(base());
    const changed = (patch: (coverage: PackageCoverage) => void) => {
      const next = base();
      patch(next.coverage);
      expect(buildMergeFingerprint(next), "fingerprint must change").not.toBe(a);
    };
    changed((coverage) => { coverage.mode = "expanded"; });
    changed((coverage) => { coverage.requiresContentConfirmation = true; });
    changed((coverage) => { coverage.requiresExpansionConfirmation = true; });
    changed((coverage) => { coverage.matches[10].bodyEqual = false; });
    changed((coverage) => { coverage.matches[10].target = "1"; });
    changed((coverage) => { coverage.matches.pop(); });
    changed((coverage) => { coverage.extra.push("501"); });
    changed((coverage) => { coverage.missing.push("451"); });
    // Texts that could not be compared are bound as that, not as an empty coverage.
    expect(buildMergeFingerprint({ ...base(), coverage: null })).not.toBe(a);
    expect(buildMergeFingerprint({ ...base(), coverage: null })).toBe(buildMergeFingerprint({ ...base(), coverage: null }));
  });
});

describe("decideMergeProtection - what later catalog writes may do", () => {
  const asSource = { recordId: 1, role: "source" as const, otherEpisodeId: 20 };
  const asTarget = { recordId: 1, role: "target" as const, otherEpisodeId: 10 };

  it("an episode outside every merge is free to change", () => {
    expect(decideMergeProtection(undefined, { kind: "delete" })).toBe("allow");
    expect(decideMergeProtection(undefined, { kind: "update", data: { isPublished: false } })).toBe("allow");
  });

  it("the archived source can never be edited, republished or deleted", () => {
    expect(decideMergeProtection(asSource, { kind: "delete" })).toBe("blocked_source");
    expect(decideMergeProtection(asSource, { kind: "update", data: { isPublished: true } })).toBe("blocked_source");
    expect(decideMergeProtection(asSource, { kind: "update", data: { content: "x" } })).toBe("blocked_source");
    expect(decideMergeProtection(asSource, { kind: "update", data: {} })).toBe("blocked_source");
  });

  it("the target may not be deleted, hidden or turned into another package", () => {
    expect(decideMergeProtection(asTarget, { kind: "delete" })).toBe("blocked_target");
    expect(decideMergeProtection(asTarget, { kind: "update", data: { isPublished: false } })).toBe("blocked_target");
    expect(decideMergeProtection(asTarget, { kind: "update", data: { episodeNumber: "451 - 501" } })).toBe("blocked_target");
    expect(decideMergeProtection(asTarget, { kind: "update", data: { saleMode: "chapter" } })).toBe("blocked_target");
    expect(decideMergeProtection(asTarget, { kind: "update", data: { novelId: 8 } })).toBe("blocked_target");
  });

  it("the target may be corrected: text, title, price, and an identity column that does not change", () => {
    expect(decideMergeProtection(asTarget, { kind: "update", data: { content: packContent() + "\nfixed", price: "25.00", title: "t" } }, { episodeNumber: "451 - 500" })).toBe("allow");
    for (const content of ["", null, "fixed", packContent(452, 49), packContent(451, 49), packContent() + "\nบทที่ 500 ซ้ำ\ntext"]) {
      expect(decideMergeProtection(asTarget, { kind: "update", data: { content } }, { episodeNumber: "451 - 500" })).toBe("blocked_target");
    }
    expect(decideMergeProtection(asTarget, { kind: "update", data: { saleMode: "package" } }, { saleMode: "package" })).toBe("allow");
    // Without the current row the helper cannot tell a change from a no-op.
    expect(decideMergeProtection(asTarget, { kind: "update", data: { saleMode: "package" } })).toBe("blocked_target");
  });
});
